import { eq, and, gte, lt, sql, isNotNull } from 'drizzle-orm';
import { getDb } from '../db/index.js';
import { rateLimits, usageRecords, users, apiKeys, apps } from '../db/schema.js';
import type { AuthContext } from '../middleware/auth.js';
import {
  rateLimitConfigCacheKey,
  getRateLimitConfigCache,
  setRateLimitConfigCache,
  type CachedRateLimitRow,
} from './quota-cache.js';
import { getQuotaBoost, applyBoostToRow } from './quota-boost.js';

export const DEFAULT_MAX_TOKENS = 4096;

export type QuotaTargetType = 'app' | 'user' | 'api_key';

export interface QuotaCheck {
  type: QuotaTargetType;
  id: number;
}

// Quota cycles are measured in Beijing time (UTC+8): a "day" runs from
// 00:00 to 24:00 CST, matching what admins expect on the dashboard. The
// returned Date is a UTC instant (the lower bound for usage_records queries).
const QUOTA_TZ_OFFSET_MS = 8 * 60 * 60 * 1000;

/**
 * Start of the current quota day in Beijing time (UTC+8), as a UTC Date.
 */
export function getDayStart(): Date {
  const now = new Date();
  // Shift into Beijing wall-clock, truncate to the day, then shift back to UTC.
  const bj = new Date(now.getTime() + QUOTA_TZ_OFFSET_MS);
  return new Date(Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate()) - QUOTA_TZ_OFFSET_MS);
}

/**
 * Start of the current quota month in Beijing time (UTC+8), as a UTC Date.
 */
export function getMonthStart(): Date {
  const now = new Date();
  const bj = new Date(now.getTime() + QUOTA_TZ_OFFSET_MS);
  return new Date(Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), 1) - QUOTA_TZ_OFFSET_MS);
}

/**
 * Start of the previous quota month in Beijing time (UTC+8), as a UTC Date.
 * Used to report last month's usage on the dashboard (the full natural month
 * before the current quota month). month-1 rolls back into December of the
 * prior year automatically (Date.UTC normalises a negative month).
 */
export function getPrevMonthStart(): Date {
  const now = new Date();
  const bj = new Date(now.getTime() + QUOTA_TZ_OFFSET_MS);
  return new Date(Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth() - 1, 1) - QUOTA_TZ_OFFSET_MS);
}

/**
 * End of the current quota day in Beijing time (tomorrow 00:00 CST), as a UTC
 * Date — when a daily-window limit auto-resets. China has no DST, so +24h on
 * the truncated instant is exact.
 */
export function getDayReset(): Date {
  return new Date(getDayStart().getTime() + 24 * 60 * 60 * 1000);
}

/**
 * End of the current quota month in Beijing time (1st of next month 00:00
 * CST), as a UTC Date — when a monthly-window limit auto-resets. Date.UTC
 * normalises month=12 into January of the next year.
 */
export function getMonthReset(): Date {
  const now = new Date();
  const bj = new Date(now.getTime() + QUOTA_TZ_OFFSET_MS);
  return new Date(Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth() + 1, 1) - QUOTA_TZ_OFFSET_MS);
}

/**
 * Extract the client-declared output cap for quota precheck estimation.
 * Reads the field each protocol actually uses — CC legacy `max_tokens`,
 * Responses API `max_output_tokens`, CC o-series `max_completion_tokens`,
 * Anthropic `max_tokens` — falling back through them in that order.
 * (Previously only `max_tokens` was read, so every /responses request and
 * every o-series CC request fell through to the DEFAULT_MAX_TOKENS=4096
 * estimate even when the client declared 64k — under-blocking — and clients
 * that send no cap were still charged the flat 4096.)
 * Returns DEFAULT_MAX_TOKENS if all are absent or invalid.
 */
export function extractMaxTokens(body: unknown, path: string): number {
  // Image generation / edits do not consume tokens (per-image billing for the
  // legacy series; gpt-image bills on the response's real usage, not an
  // estimate). Covers /images/generations + /images/edits (variations is
  // retired upstream but would land here too, harmlessly).
  if (path.includes('/images/')) return 0;

  if (!body || typeof body !== 'object') return DEFAULT_MAX_TOKENS;

  const b = body as Record<string, unknown>;
  for (const key of ['max_tokens', 'max_output_tokens', 'max_completion_tokens']) {
    const raw = b[key];
    if (typeof raw === 'number' && raw > 0) return raw;
  }
  return DEFAULT_MAX_TOKENS;
}

/**
 * Build ordered quota check targets from auth context.
 * Order: app -> user -> api_key (only includes present targets).
 */
export function buildQuotaChecks(auth: AuthContext): QuotaCheck[] {
  const checks: QuotaCheck[] = [];

  if (auth.appId != null) {
    checks.push({ type: 'app', id: auth.appId });
  }
  if (auth.userId != null) {
    checks.push({ type: 'user', id: auth.userId });
  }
  checks.push({ type: 'api_key', id: auth.keyId });

  return checks;
}

/**
 * Maps quota target type to the corresponding FK column on usage_records.
 */
export function quotaTargetColumn(type: QuotaTargetType): 'apiKeyId' | 'userId' | 'appId' {
  switch (type) {
    case 'api_key': return 'apiKeyId';
    case 'user': return 'userId';
    case 'app': return 'appId';
  }
}

/**
 * Sum total tokens used by a target in a half-open time range [since, until).
 * `until` is optional for backward compatibility (open-ended upper bound).
 * Used for daily/monthly usage (since only) and last-month usage
 * (since = prev month start, until = current month start).
 * `model` optionally scopes the sum to a single virtual model id (per-key
 * model limits); usage_records.model stores the same virtual id the client
 * sent in body.model, so precheck and accounting share one vocabulary.
 *
 * NOTE: this function queries usage_records directly — the 5s precheck cache
 * lives one layer up in quota-check.ts and only caches daily/monthly, so
 * adding `until` here cannot collide with it.
 */
export async function sumTokensUsed(
  check: QuotaCheck,
  since: Date,
  until?: Date,
  model?: string,
): Promise<number> {
  const db = getDb();
  const column = usageRecords[quotaTargetColumn(check.type)];

  const conditions = [
    eq(column, check.id),
    gte(usageRecords.recordTime, since),
  ];
  if (until) conditions.push(lt(usageRecords.recordTime, until));
  if (model !== undefined) conditions.push(eq(usageRecords.model, model));

  const [result] = await db
    .select({
      total: sql<string>`COALESCE(SUM(${usageRecords.totalTokens}), 0)`,
    })
    .from(usageRecords)
    .where(and(...conditions));

  return Number(result?.total ?? 0);
}

/**
 * Batched quota-window usage for GET /admin/quotas/overview: one
 * CASE-aggregated query per target type returns today/month/lastMonth tokens
 * for ALL targets at once, replacing the per-entity 3-window queries the old
 * overview frontend made (N+1: 150 requests × 3 SUM queries → 1 endpoint).
 *
 * Window bounds are byte-for-byte the same helpers sumTokensUsed uses
 * (Beijing day/month boundaries), and the metric is the same SUM(total_tokens)
 * — the overview cards can never drift from quota enforcement. The scan
 * filters record_time >= prevMonthStart and walks the whole (small,
 * hour-aggregated) usage_records table; measured ~125ms at 40k rows, no
 * extra index needed (and none helps: record_time leads no index).
 */
export async function sumTokensUsedByTarget(
  type: QuotaTargetType,
): Promise<Map<number, { today: number; month: number; lastMonth: number }>> {
  const db = getDb();
  const column = usageRecords[quotaTargetColumn(type)];
  const dayStart = getDayStart();
  const monthStart = getMonthStart();
  const prevMonthStart = getPrevMonthStart();

  const rows = await db
    .select({
      targetId: column,
      today: sql<string>`COALESCE(SUM(CASE WHEN ${usageRecords.recordTime} >= ${dayStart} THEN ${usageRecords.totalTokens} ELSE 0 END), 0)`,
      month: sql<string>`COALESCE(SUM(CASE WHEN ${usageRecords.recordTime} >= ${monthStart} THEN ${usageRecords.totalTokens} ELSE 0 END), 0)`,
      lastMonth: sql<string>`COALESCE(SUM(CASE WHEN ${usageRecords.recordTime} >= ${prevMonthStart} AND ${usageRecords.recordTime} < ${monthStart} THEN ${usageRecords.totalTokens} ELSE 0 END), 0)`,
    })
    .from(usageRecords)
    .where(and(isNotNull(column), gte(usageRecords.recordTime, prevMonthStart)))
    .groupBy(column);

  const map = new Map<number, { today: number; month: number; lastMonth: number }>();
  for (const row of rows) {
    // userId/appId 列可空（WHERE IS NOT NULL 已排除），类型层面再收窄一次
    if (row.targetId == null) continue;
    map.set(row.targetId, {
      today: Number(row.today ?? 0),
      month: Number(row.month ?? 0),
      lastMonth: Number(row.lastMonth ?? 0),
    });
  }
  return map;
}

/**
 * Per-model today/month token usage for one API key, for the quota dialog.
 * One query over the current quota month, grouped by model, with today's
 * window as a CASE inside the aggregation (avoids a second scan). SUM over
 * mysql2 returns DECIMAL strings, hence the Number() wraps.
 */
export async function getUsageByModelForKey(
  apiKeyId: number,
): Promise<Array<{ model: string; todayTokens: number; monthTokens: number }>> {
  const db = getDb();

  const rows = await db
    .select({
      model: usageRecords.model,
      todayTokens: sql<string>`COALESCE(SUM(CASE WHEN ${usageRecords.recordTime} >= ${getDayStart()} THEN ${usageRecords.totalTokens} ELSE 0 END), 0)`,
      monthTokens: sql<string>`COALESCE(SUM(${usageRecords.totalTokens}), 0)`,
    })
    .from(usageRecords)
    .where(
      and(
        eq(usageRecords.apiKeyId, apiKeyId),
        gte(usageRecords.recordTime, getMonthStart()),
      ),
    )
    .groupBy(usageRecords.model);

  return rows.map((row) => ({
    model: row.model,
    todayTokens: Number(row.todayTokens),
    monthTokens: Number(row.monthTokens),
  }));
}

/**
 * Load rate_limits configuration for a specific target.
 * Returns null if no rate_limits row exists for this target.
 *
 * Redis-backed 5s cache (including cached "no row" — most targets have none,
 * which is where the savings are): this is read on EVERY request (quota
 * precheck per target, post-response checkQuota, the rate limiter) yet the
 * config almost never changes — uncached it cost 2-6 point queries per
 * request. The admin PUT path invalidates explicitly, so config changes
 * apply immediately; other writers (direct DB edits) land within the TTL.
 * Callers treat a null return as "no limits" either way, so a stale row
 * only shifts quota enforcement by ≤5s.
 */
export async function getRateLimitConfig(
  type: QuotaTargetType | 'global',
  id: number | null,
): Promise<CachedRateLimitRow | null> {
  const cacheKey = rateLimitConfigCacheKey(type, id);
  const cached = await getRateLimitConfigCache(cacheKey);
  if (cached !== undefined) return cached;

  const db = getDb();

  const condition = id !== null
    ? and(eq(rateLimits.targetType, type), eq(rateLimits.targetId, id))
    : eq(rateLimits.targetType, type);

  const [limit] = await db
    .select()
    .from(rateLimits)
    .where(condition)
    .limit(1);

  // Cache only the business fields — Date columns don't round-trip JSON and
  // no consumer of this function reads the timestamps.
  const row: CachedRateLimitRow | null = limit
    ? {
        id: limit.id,
        targetType: limit.targetType,
        targetId: limit.targetId,
        rpm: limit.rpm,
        qps: limit.qps,
        dailyTokens: limit.dailyTokens,
        monthlyTokens: limit.monthlyTokens,
      }
    : null;

  // 临时额度（quota boost）单一注入点：在写缓存前合并生效中的临时上限。
  // 所有下游（预检 quota-check、响应后禁用 checkQuota、自动恢复
  // tryRestoreQuota、解封诊断 diagnoseQuotaWindows、限流器）都经本函数读
  // limit，合并后自动按临时值执行；缓存的也是合并值（boost 设置/解除时
  // invalidateRateLimitConfig 保证即刻生效）。getQuotaBoost 内部 fail-open
  //（Redis 不可达 → 原额度）。global 行（id=null）无临时额度语义，跳过。
  let effective = row;
  if (id !== null && type !== 'global') {
    const boost = await getQuotaBoost(type, id);
    effective = applyBoostToRow(row, boost, type, id);
  }

  await setRateLimitConfigCache(cacheKey, effective);
  return effective;
}

/**
 * Check whether a target is CURRENTLY over quota (DB-accurate — uses
 * sumTokensUsed, which queries usage_records directly, NOT the 5s precheck
 * cache). Shared by the post-response auto-disable (usage-track) and the
 * on-request lazy restore (auth) so the two can never drift apart. "Over"
 * means the daily OR monthly limit is met/exceeded; a target with no
 * rate_limits row is never over quota.
 */
export async function checkQuota(
  check: QuotaCheck,
): Promise<{ over: boolean; reason?: string }> {
  const limit = await getRateLimitConfig(check.type, check.id);
  if (!limit) return { over: false };

  if (limit.dailyTokens != null) {
    const used = await sumTokensUsed(check, getDayStart());
    if (used >= limit.dailyTokens) {
      return { over: true, reason: `daily token quota exceeded (used: ${used}, limit: ${limit.dailyTokens})` };
    }
  }
  if (limit.monthlyTokens != null) {
    const used = await sumTokensUsed(check, getMonthStart());
    if (used >= limit.monthlyTokens) {
      return { over: true, reason: `monthly token quota exceeded (used: ${used}, limit: ${limit.monthlyTokens})` };
    }
  }
  return { over: false };
}

// ── 配额超限窗口诊断（管理员可观测性，2026-12）──────────────────────────
// 「解了又封」的根因：restore 只改 status 不动用量，若某窗口（日/月）当前
// 仍超限，响应后检查会立即再次禁用。诊断给出「哪个窗口、用量/限额、何时
// 自然恢复」，restore 据此拒绝注定无效的解封（409），配额对话框据此展示。

export interface QuotaWindowDiagnosis {
  window: 'daily' | 'monthly';
  used: number;
  limit: number;
  /** 该窗口自动恢复的时刻（北京窗口边界），UTC ISO 串。 */
  resetsAt: string;
}

/**
 * List the quota windows a target is CURRENTLY over — same accuracy and
 * thresholds as checkQuota/tryRestoreQuota (DB sums via sumTokensUsed,
 * `used >= limit`, unconfigured windows omitted), but carrying the numbers
 * and reset time so callers can explain WHY and WHEN instead of a bare
 * boolean. Empty array = nothing exceeded (a restore would stick).
 */
export async function diagnoseQuotaWindows(
  check: QuotaCheck,
): Promise<QuotaWindowDiagnosis[]> {
  const limit = await getRateLimitConfig(check.type, check.id);
  if (!limit) return [];

  const windows: QuotaWindowDiagnosis[] = [];
  if (limit.dailyTokens != null) {
    const used = await sumTokensUsed(check, getDayStart());
    if (used >= limit.dailyTokens) {
      windows.push({
        window: 'daily',
        used,
        limit: limit.dailyTokens,
        resetsAt: getDayReset().toISOString(),
      });
    }
  }
  if (limit.monthlyTokens != null) {
    const used = await sumTokensUsed(check, getMonthStart());
    if (used >= limit.monthlyTokens) {
      windows.push({
        window: 'monthly',
        used,
        limit: limit.monthlyTokens,
        resetsAt: getMonthReset().toISOString(),
      });
    }
  }
  return windows;
}

/**
 * Write a target's status. Shared by the auto-disable (→ quota_exceeded) and
 * the lazy/manual restore (→ active). There is no DB-level foreign key
 * (project convention: no relations()), so this is the single place that
 * flips the status column on users / api_keys / apps. Callers always pass a
 * status that is valid for all three enums ('active' | 'quota_exceeded').
 */
export async function setTargetStatus(
  type: QuotaTargetType,
  id: number,
  status: 'active' | 'quota_exceeded',
): Promise<void> {
  const db = getDb();
  if (type === 'api_key') {
    await db.update(apiKeys).set({ status }).where(eq(apiKeys.id, id));
  } else if (type === 'user') {
    await db.update(users).set({ status }).where(eq(users.id, id));
  } else {
    await db.update(apps).set({ status }).where(eq(apps.id, id));
  }
}

/**
 * Lazy restore: if a target was auto-disabled but its usage has since dropped
 * below BOTH limits — because the quota day/month rolled over past midnight
 * Beijing time (getDayStart/getMonthStart advanced, usage counter reset to 0),
 * or an admin raised the limit — flip it back to active. Returns true when
 * restored.
 *
 * Called from authMiddleware on every request that hits a quota_exceeded
 * target, so restoration is automatic and zero-delay with no background timer.
 * Deliberately uses DB-accurate checkQuota (not the 5s precheck cache): a
 * false "restored" would let an actually-over-quota target back in.
 */
export async function tryRestoreQuota(
  type: QuotaTargetType,
  id: number,
): Promise<boolean> {
  const { over } = await checkQuota({ type, id });
  if (over) return false;
  await setTargetStatus(type, id, 'active');
  return true;
}
