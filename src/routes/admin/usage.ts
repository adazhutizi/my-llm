import { Hono } from 'hono';
import {
  getUsageOverview,
  getUsageByKey,
  getUsageByApp,
  getUsageByUser,
  getUsageByModel,
  getUsageTrends,
  getUsageByAppUser,
  getUsageByFeature,
  getUsageByUsers,
  getUsageByUsersWithModels,
} from '../../db/repositories/usage.js';
import { getUserIdByIdentifier } from '../../db/repositories/users.js';
import { readFilterSource, type FilterSource } from '../../utils/filter-source.js';

export const adminUsage = new Hono();

/** 批量工号查询的单次上限：对账场景几十到几百，200 防滥用（与 modelPolicy
 *  等校验上限同量级）。 */
const BY_USERS_MAX = 200;

/**
 * 分组管理员的范围注入（仅概览页放行的 /overview、/trends 两端点调用）：
 * 聚合统计强制限定在辖组成员身上（usage_records.user_id ∈ 成员子查询），
 * 与客户端其余过滤 AND 交集。密钥登录 user 进不了这两个端点（白名单
 * roles 限定），管理员 token 不注入、行为不变。
 */
function scopedGroupIds(
  auth: { adminRole?: string; adminGroupIds?: number[] } | undefined,
): number[] | undefined {
  return auth?.adminRole === 'group_admin' ? (auth.adminGroupIds ?? []) : undefined;
}

/**
 * userId / identifier 过滤参数解析（外部系统对接，2026-12 修「外部只知道
 * 用户标识」的设计缺口）：identifier 是对外唯一锚点，内部 id 对外不可见，
 * 故统计端点与 userId 等价地接受 identifier。两者互斥（同传 400，避免
 * 歧义）；identifier 点查换算 id，找不到 → 0 哨兵（users.id 自增从 1 起，
 * WHERE user_id = 0 恒空）——统计接口对不存在的实体返回空结果而非 404。
 */
async function resolveUserIdParam(
  q: FilterSource,
): Promise<{ ok: true; userId?: number } | { ok: false; error: string }> {
  // 空串/空白视为未传（与 logs.ts 的 truthiness 判定同口径）：否则 ?userId=
  // 会变成 Number('')=0 的恒空哨兵，旧行为是不过滤。
  const rawId = q.get('userId')?.trim() || undefined;
  const identifier = q.get('identifier')?.trim() || undefined;
  if (rawId !== undefined && identifier !== undefined) {
    return { ok: false, error: 'userId 与 identifier 不能同时传入' };
  }
  if (identifier !== undefined) {
    return { ok: true, userId: (await getUserIdByIdentifier(identifier)) ?? 0 };
  }
  return { ok: true, userId: rawId !== undefined ? Number(rawId) : undefined };
}

// 本组全部端点支持 GET（query）与 POST（JSON body，WAF 友好）双方法，参数
// 同名同义——经 readFilterSource 统一读取，解析逻辑单份维护。POST 查询对
// readonly 对接密钥放行（middleware/admin-auth.ts 的 QUERY_POST_ENDPOINTS）。
function dualMethod(path: string, handler: (c: import('hono').Context) => Promise<Response>) {
  adminUsage.get(path, handler);
  adminUsage.post(path, handler);
}

async function readFilters(c: import('hono').Context) {
  const q = await readFilterSource(c);
  if (q === null) return { error: 'Invalid JSON body' as const };
  const startDate = q.get('startDate') ? new Date(q.get('startDate')!) : undefined;
  const endDate = q.get('endDate') ? new Date(q.get('endDate')!) : undefined;
  return { q, startDate, endDate };
}

// GET/POST /admin/usage/overview - aggregated stats
dualMethod('/overview', async (c) => {
  const f = await readFilters(c);
  if ('error' in f) return c.json({ error: f.error }, 400);
  const user = await resolveUserIdParam(f.q);
  if (!user.ok) return c.json({ error: user.error }, 400);
  const apiKeyId = f.q.get('apiKeyId') ? Number(f.q.get('apiKeyId')) : undefined;
  const appId = f.q.get('appId') ? Number(f.q.get('appId')) : undefined;

  const overview = await getUsageOverview({
    startDate: f.startDate,
    endDate: f.endDate,
    apiKeyId,
    appId,
    userId: user.userId,
    groupIds: scopedGroupIds(c.get('auth')),
  });
  return c.json({ data: overview });
});

// GET/POST /admin/usage/by-key - usage by API key
dualMethod('/by-key', async (c) => {
  const f = await readFilters(c);
  if ('error' in f) return c.json({ error: f.error }, 400);
  const apiKeyId = f.q.get('apiKeyId') ? Number(f.q.get('apiKeyId')) : undefined;
  if (apiKeyId === undefined) {
    return c.json({ error: 'apiKeyId 参数缺失（GET query 或 POST body）' }, 400);
  }
  const items = await getUsageByKey(apiKeyId, { startDate: f.startDate, endDate: f.endDate });
  return c.json({ data: items });
});

// GET/POST /admin/usage/by-app - usage by app
dualMethod('/by-app', async (c) => {
  const f = await readFilters(c);
  if ('error' in f) return c.json({ error: f.error }, 400);
  const appId = f.q.get('appId') ? Number(f.q.get('appId')) : undefined;
  if (appId === undefined) {
    return c.json({ error: 'appId 参数缺失（GET query 或 POST body）' }, 400);
  }
  const items = await getUsageByApp(appId, { startDate: f.startDate, endDate: f.endDate });
  return c.json({ data: items });
});

// GET/POST /admin/usage/by-user - usage by user
dualMethod('/by-user', async (c) => {
  const f = await readFilters(c);
  if ('error' in f) return c.json({ error: f.error }, 400);
  const user = await resolveUserIdParam(f.q);
  if (!user.ok) return c.json({ error: user.error }, 400);
  if (user.userId === undefined) {
    return c.json({ error: 'userId（或 identifier）参数缺失（GET query 或 POST body）' }, 400);
  }
  const items = await getUsageByUser(user.userId, { startDate: f.startDate, endDate: f.endDate });
  return c.json({ data: items });
});

// GET/POST /admin/usage/by-model - usage grouped by model
// 支持实体过滤（userId/identifier/apiKeyId/appId，2026-12 补齐：「某用户各
// 模型用量」是 usage scope 内最自然的查询，此前只有 reports/by-model 支持
// 用户过滤——那要额外的 reports 授权）。repo 的 buildDateConditions 本就
// 处理全部实体条件，此前只是路由没传。
dualMethod('/by-model', async (c) => {
  const f = await readFilters(c);
  if ('error' in f) return c.json({ error: f.error }, 400);
  const user = await resolveUserIdParam(f.q);
  if (!user.ok) return c.json({ error: user.error }, 400);
  const apiKeyId = f.q.get('apiKeyId') ? Number(f.q.get('apiKeyId')) : undefined;
  const appId = f.q.get('appId') ? Number(f.q.get('appId')) : undefined;

  const items = await getUsageByModel({
    startDate: f.startDate,
    endDate: f.endDate,
    apiKeyId,
    appId,
    userId: user.userId,
  });
  return c.json({ data: items });
});

// GET/POST /admin/usage/trends - time series trends
dualMethod('/trends', async (c) => {
  const f = await readFilters(c);
  if ('error' in f) return c.json({ error: f.error }, 400);
  const user = await resolveUserIdParam(f.q);
  if (!user.ok) return c.json({ error: user.error }, 400);
  const granularity = (f.q.get('granularity') ?? 'day') as 'hour' | 'day' | 'week' | 'month';
  const apiKeyId = f.q.get('apiKeyId') ? Number(f.q.get('apiKeyId')) : undefined;
  const appId = f.q.get('appId') ? Number(f.q.get('appId')) : undefined;

  const items = await getUsageTrends({
    startDate: f.startDate,
    endDate: f.endDate,
    granularity,
    apiKeyId,
    appId,
    userId: user.userId,
    groupIds: scopedGroupIds(c.get('auth')),
  });
  return c.json({ data: items });
});

// GET/POST /admin/usage/by-app-user - usage by app end-users (from request_logs)
dualMethod('/by-app-user', async (c) => {
  const f = await readFilters(c);
  if ('error' in f) return c.json({ error: f.error }, 400);
  const appId = f.q.get('appId') ? Number(f.q.get('appId')) : undefined;
  const page = f.q.get('page') ? Number(f.q.get('page')) : undefined;
  const pageSize = f.q.get('pageSize') ? Number(f.q.get('pageSize')) : undefined;
  const featureId = f.q.get('featureId') || undefined;
  const search = f.q.get('search')?.trim() || undefined;

  const result = await getUsageByAppUser({ appId, featureId, search, startDate: f.startDate, endDate: f.endDate, page, pageSize });
  return c.json({
    data: result.data,
    summary: result.summary,
    pagination: {
      page: result.page,
      pageSize: result.pageSize,
      total: result.total,
    },
  });
});

// GET/POST /admin/usage/by-users - 批量按用户（工号）聚合用量（外部对账场景）
// identifiers（工号列表，数组或逗号分隔）与 userIds 二选一；返回每用户一行
// 汇总（**无用量也返回全 0 行**——对账要「查了就有行」），未命中的工号单列
// missing（对账方好发现打错的工号）。本端点全字段真 number（无 usage 系
// DECIMAL 字符串包袱）。行序按请求的工号顺序重排。
dualMethod('/by-users', async (c) => {
  const f = await readFilters(c);
  if ('error' in f) return c.json({ error: f.error }, 400);

  // identifiers：POST body 数组 / GET 重复参数或逗号分隔，统一 split+trim+去空
  const rawIdentifiers = f.q.getArray('identifiers') ?? [];
  const identifiers = [
    ...new Set(
      rawIdentifiers
        .flatMap((v) => v.split(','))
        .map((v) => v.trim())
        .filter((v) => v.length > 0),
    ),
  ];
  const rawUserIds = f.q.getArray('userIds') ?? [];
  const userIds = [
    ...new Set(
      rawUserIds
        .flatMap((v) => v.split(','))
        .map((v) => Number(v.trim()))
        .filter((n) => Number.isInteger(n) && n > 0),
    ),
  ];

  if (identifiers.length > 0 && userIds.length > 0) {
    return c.json({ error: 'identifiers 与 userIds 不能同时传入' }, 400);
  }
  if (identifiers.length === 0 && userIds.length === 0) {
    return c.json({ error: 'identifiers（或 userIds）参数缺失（GET query 或 POST body）' }, 400);
  }
  if (identifiers.length > BY_USERS_MAX || userIds.length > BY_USERS_MAX) {
    return c.json({ error: `单次最多查询 ${BY_USERS_MAX} 个用户` }, 400);
  }

  // groupBy=model：多用户×模型细分——每用户对象多一个 models 明细数组
  // （按 totalTokens 降序），用户层总量 = 各模型之和（JS 累加）；无用量用户
  // models 为空数组但行仍在。缺省 groupBy 行为不变（每用户一行汇总）。
  const groupByModel = f.q.get('groupBy') === 'model';

  if (groupByModel) {
    const rows = await getUsageByUsersWithModels({
      ...(identifiers.length > 0 ? { identifiers } : {}),
      ...(userIds.length > 0 ? { userIds } : {}),
      startDate: f.startDate,
      endDate: f.endDate,
    });
    // 折叠扁平行 → 每用户 { ...身份, 总量, models[] }；model=null 行（无任何
    // 用量）只保留身份与全 0 总量，不进 models。
    const byIdentifier = new Map<
      string,
      {
        userId: number;
        identifier: string;
        username: string;
        totalTokens: number;
        totalPromptTokens: number;
        totalCompletionTokens: number;
        totalCacheReadTokens: number;
        totalCacheCreationTokens: number;
        totalRequests: number;
        totalErrors: number;
        models: { model: string; totalTokens: number; totalPromptTokens: number; totalCompletionTokens: number; totalCacheReadTokens: number; totalCacheCreationTokens: number; totalRequests: number; totalErrors: number }[];
      }
    >();
    for (const r of rows) {
      let entry = byIdentifier.get(r.identifier);
      if (!entry) {
        entry = {
          userId: r.userId,
          identifier: r.identifier,
          username: r.username,
          totalTokens: 0,
          totalPromptTokens: 0,
          totalCompletionTokens: 0,
          totalCacheReadTokens: 0,
          totalCacheCreationTokens: 0,
          totalRequests: 0,
          totalErrors: 0,
          models: [],
        };
        byIdentifier.set(r.identifier, entry);
      }
      if (r.model != null) {
        entry.models.push({
          model: r.model,
          totalTokens: r.totalTokens,
          totalPromptTokens: r.totalPromptTokens,
          totalCompletionTokens: r.totalCompletionTokens,
          totalCacheReadTokens: r.totalCacheReadTokens,
          totalCacheCreationTokens: r.totalCacheCreationTokens,
          totalRequests: r.totalRequests,
          totalErrors: r.totalErrors,
        });
        entry.totalTokens += r.totalTokens;
        entry.totalPromptTokens += r.totalPromptTokens;
        entry.totalCompletionTokens += r.totalCompletionTokens;
        entry.totalCacheReadTokens += r.totalCacheReadTokens;
        entry.totalCacheCreationTokens += r.totalCacheCreationTokens;
        entry.totalRequests += r.totalRequests;
        entry.totalErrors += r.totalErrors;
      }
    }
    for (const entry of byIdentifier.values()) {
      entry.models.sort((a, b) => b.totalTokens - a.totalTokens);
    }
    const ordered = identifiers.map((id) => byIdentifier.get(id)).filter((r) => r !== undefined);
    const missing = identifiers.filter((id) => !byIdentifier.has(id));
    return c.json({ data: ordered, ...(missing.length > 0 ? { missing } : {}) });
  }

  const rows = await getUsageByUsers({
    ...(identifiers.length > 0 ? { identifiers } : {}),
    ...(userIds.length > 0 ? { userIds } : {}),
    startDate: f.startDate,
    endDate: f.endDate,
  });

  // 按请求顺序重排 + 未命中工号报告
  const byIdentifier = new Map(rows.map((r) => [r.identifier, r]));
  const ordered = identifiers.map((id) => byIdentifier.get(id)).filter((r) => r !== undefined);
  const missing = identifiers.filter((id) => !byIdentifier.has(id));

  return c.json({ data: ordered, ...(missing.length > 0 ? { missing } : {}) });
});

// GET/POST /admin/usage/by-feature - usage grouped by feature identifier
dualMethod('/by-feature', async (c) => {
  const f = await readFilters(c);
  if ('error' in f) return c.json({ error: f.error }, 400);
  const appId = f.q.get('appId') ? Number(f.q.get('appId')) : undefined;
  const appUserId = f.q.get('appUserId') || undefined;
  const page = f.q.get('page') ? Number(f.q.get('page')) : undefined;
  const pageSize = f.q.get('pageSize') ? Number(f.q.get('pageSize')) : undefined;
  const search = f.q.get('search')?.trim() || undefined;

  const result = await getUsageByFeature({ appId, appUserId, search, startDate: f.startDate, endDate: f.endDate, page, pageSize });
  return c.json({
    data: result.data,
    summary: result.summary,
    pagination: {
      page: result.page,
      pageSize: result.pageSize,
      total: result.total,
    },
  });
});
