import { desc, inArray, isNotNull, sql, type SQL } from 'drizzle-orm';
import type { MySqlColumn } from 'drizzle-orm/mysql-core';
import { getDb } from '../index.js';
import { requestDetails, requestLogs, usageRecords, virtualModels } from '../schema.js';

// 模型记录清理（系统设置）：客户端填错/未登记的模型名会连同请求落进
// request_logs（model 列原样存 body.model），DISTINCT 后进日志/报表的模型
// 过滤器选项，永远清不掉。这里提供「出现过哪些模型名 + 各自体量」的列表
// 与按模型名彻底删除三表记录的清理入口（见 routes/admin/settings.ts）。

/** One model name observed in request_logs (the filter-dropdown vocabulary). */
export interface ModelRecordRow {
  model: string;
  requestCount: number;
  totalTokens: number;
  /** UTC ISO string of the most recent request under this model name. */
  lastSeenAt: string | null;
  /** Whether the name matches a registered virtual_models.model_id row. */
  isRegistered: boolean;
}

export interface ModelCleanupResult {
  requestLogs: number;
  requestDetails: number;
  usageRecords: number;
}

/**
 * drizzle/mysql2 的 delete() resolve 为原始 [ResultSetHeader, fields] 元组，
 * 行数在 res[0].affectedRows（对 mock 场景也兼容对象形态）。
 */
function affectedRows(res: unknown): number {
  const head = Array.isArray(res) ? res[0] : res;
  const n = (head as { affectedRows?: unknown } | undefined)?.affectedRows;
  const num = Number(n);
  return Number.isFinite(num) ? num : 0;
}

/** mysql2 对 DATETIME 经 typeCast 返 UTC 字面量字符串（session 钉死 UTC），
 *  拼上 T/Z 才能被 Date 按 UTC 正确解析 —— 与 drizzle 列 mapper 的
 *  `new Date(value + '+0000')` 同口径。 */
function toUtcIso(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  let literal = String(value).trim().replace(' ', 'T');
  if (literal.endsWith('Z')) return isNaN(new Date(literal).getTime()) ? null : new Date(literal).toISOString();
  const d = new Date(`${literal}Z`);
  return isNaN(d.getTime()) ? null : d.toISOString();
}

/** List every model name seen in request_logs with aggregates, flagging names
 *  that are NOT registered in virtual_models (typo'd client model ids).
 *
 *  性能设计（2026-12，修「列表加载很慢」）：request_logs 是 180 天明细表
 *  （千万行级），原单条 GROUP BY + SUM(token 四列) + MAX(created_at) 全表扫
 *  + 每行回表，几十秒级。拆成四条各走索引/小表的查询：
 *  1. model + COUNT(*) + MAX(id) —— 走 idx_request_logs_model 覆盖索引
 *     （InnoDB 二级索引叶子含 PK，(model,id) 全在索引内，不回表）；
 *  2. 每模型 MAX(id) 的 PK IN 点查拿 created_at（不同模型数 ≤ 数百）；
 *  3. token 总量改从 usage_records 小时聚合表 GROUP BY（行数小几个量级，
 *     口径=配额口径 total_tokens）——不在明细表上 SUM 四列（回表随机 IO）；
 *  4. virtual_models 登记名单（小表）。
 *  列表词表仍以 request_logs 为准（=清理目标口径，usage_records 未记的
 *  model 也列出，只是 token 记 0）。 */
export async function listModelRecords(): Promise<ModelRecordRow[]> {
  const db = getDb();

  const rows = await db
    .select({
      model: requestLogs.model,
      requestCount: sql<number>`COUNT(*)`,
      lastId: sql<number>`MAX(${requestLogs.id})`,
    })
    .from(requestLogs)
    .where(isNotNull(requestLogs.model))
    .groupBy(requestLogs.model)
    .orderBy(desc(sql`COUNT(*)`));

  if (rows.length === 0) return [];

  const lastIds = rows.map((r) => Number(r.lastId)).filter((n) => Number.isFinite(n));
  const tsMap = new Map<number, Date>();
  if (lastIds.length > 0) {
    const tsRows = await db
      .select({ id: requestLogs.id, createdAt: requestLogs.createdAt })
      .from(requestLogs)
      .where(inArray(requestLogs.id, lastIds));
    for (const r of tsRows) tsMap.set(r.id, r.createdAt);
  }

  const usageRows = await db
    .select({
      model: usageRecords.model,
      // total_tokens NOT NULL DEFAULT 0：单列 SUM 无 NULL 传染，外层 COALESCE
      // 仅防御空组（GROUP BY 下实际不会发生）。
      totalTokens: sql<number>`COALESCE(SUM(${usageRecords.totalTokens}), 0)`,
    })
    .from(usageRecords)
    .groupBy(usageRecords.model);
  const tokensMap = new Map(usageRows.map((r) => [r.model, Number(r.totalTokens ?? 0)]));

  const registered = await db.select({ modelId: virtualModels.modelId }).from(virtualModels);
  const registeredSet = new Set(registered.map((r) => r.modelId));

  // mysql2 的 COUNT 是 number，SUM 经 DECIMAL 字符串回来 → 统一 Number() 包装。
  return rows.map((r) => {
    const model = r.model!;
    return {
      model,
      requestCount: Number(r.requestCount ?? 0),
      totalTokens: tokensMap.get(model) ?? 0,
      lastSeenAt: toUtcIso(tsMap.get(Number(r.lastId))),
      isRegistered: registeredSet.has(model),
    };
  });
}

/**
 * Build the model-name match condition shared by all three tables. `''` in the
 * input is the "blank name" target (route-side trim normalization of ''/' '/
 * pure-whitespace rows): it can NOT go through IN ('') — MySQL 8's default
 * utf8mb4_0900_ai_ci is NO PAD, where '' ≠ ' ', so IN ('') would silently miss
 * whitespace-only rows. REGEXP '^[[:space:]]*$' matches every blank shape
 * (empty string, spaces, tabs) under both PAD and NO PAD collations.
 */
function modelNamesCondition(col: MySqlColumn, names: string[], includeBlank: boolean): SQL {
  const conds: SQL[] = [];
  if (names.length > 0) conds.push(inArray(col, names));
  if (includeBlank) conds.push(sql`(${col} REGEXP '^[[:space:]]*$')`);
  return conds.length === 1
    ? conds[0]!
    : sql`(${sql.join(conds, sql` OR `)})`;
}

/**
 * Permanently delete every DB row recorded under the given model names:
 * request_logs + their request_details (no model column — reached via
 * request_id subquery, so it must run BEFORE the request_logs delete) +
 * usage_records. Single transaction: either all three tables are cleaned or
 * none. Stats views (reports/quota/token totals) shrink accordingly — that is
 * the point of the cleanup; Redis needs no invalidation (quota buckets have a
 * 5s TTL, log-summary caches are keyed by requestId and become unreachable).
 */
export async function cleanupModelRecords(models: string[]): Promise<ModelCleanupResult> {
  const db = getDb();
  // '' = blank-name target → REGEXP branch; the rest go through a plain IN.
  const names = models.filter((m) => m !== '');
  const includeBlank = names.length !== models.length;

  return db.transaction(async (tx) => {
    const details = await tx.delete(requestDetails).where(
      inArray(
        requestDetails.requestId,
        tx
          .select({ requestId: requestLogs.requestId })
          .from(requestLogs)
          .where(modelNamesCondition(requestLogs.model, names, includeBlank)),
      ),
    );
    const logs = await tx.delete(requestLogs).where(
      modelNamesCondition(requestLogs.model, names, includeBlank),
    );
    const usage = await tx.delete(usageRecords).where(
      modelNamesCondition(usageRecords.model, names, includeBlank),
    );

    return {
      requestLogs: affectedRows(logs),
      requestDetails: affectedRows(details),
      usageRecords: affectedRows(usage),
    };
  });
}
