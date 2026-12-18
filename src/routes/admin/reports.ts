import { Hono } from 'hono';
import {
  getReportOverview,
  getReportTrends,
  getReportByModel,
  getReportByProvider,
  getReportByStatus,
} from '../../db/repositories/reports.js';
import type { ReportFilters } from '../../db/repositories/reports.js';
import { getUserIdByIdentifier } from '../../db/repositories/users.js';
import { readFilterSource, type FilterSource } from '../../utils/filter-source.js';
import type { AuthContext } from '../../middleware/auth.js';

export const adminReports = new Hono();

// Parse the shared log-filter params (same vocabulary as GET/POST /admin/logs)
// into a ReportFilters object. Numbers use `Number(...) || undefined` so a
// malformed value collapses to undefined (and 0 never occurs for these ids).
function parseReportFilters(q: FilterSource): ReportFilters {
  return {
    apiKeyId: Number(q.get('apiKeyId')) || undefined,
    appId: Number(q.get('appId')) || undefined,
    userId: Number(q.get('userId')) || undefined,
    groupId: Number(q.get('groupId')) || undefined,
    statusCode: Number(q.get('statusCode')) || undefined,
    model: q.get('model') || undefined,
    provider: q.get('provider') || undefined,
    appUserId: q.get('appUserId') || undefined,
    featureId: q.get('featureId') || undefined,
    requestPath: q.get('requestPath') || undefined,
    userAgent: q.get('userAgent') || undefined,
    startDate: q.get('startDate') ? new Date(q.get('startDate')!) : undefined,
    endDate: q.get('endDate') ? new Date(q.get('endDate')!) : undefined,
    hideArchived: q.get('hideArchived') === 'true',
  };
}

/**
 * 受限查看者的报表范围收口（5 个端点共用）：
 * - identifier → userId 换算（外部系统对接，2026-12）：identifier 是对外
 *   唯一锚点、内部 id 对外不可见；与 userId 互斥（同传 error）。换算放在
 *   viewer 覆盖**之前**（基于客户端原始传参判定互斥；找不到 → 0 哨兵恒空）。
 * - 密钥登录（role='user'）：userId 钉在该用户（覆盖而非合并客户端传参）。
 * - 分组管理员（role='group_admin'）：groupIds 钉在辖管分组（**注入**成员
 *   子查询，与客户端其它过滤 AND 交集——传别人的 userId 只会空结果）。
 * 管理员 token 原样透传解析结果。
 */
async function scopedReportFilters(
  c: import('hono').Context,
): Promise<{ filters: ReportFilters; q?: FilterSource; error?: string }> {
  const q = await readFilterSource(c);
  if (q === null) return { filters: parseReportFilters(EMPTY_SOURCE), error: 'Invalid JSON body' };
  const filters = parseReportFilters(q);
  const identifier = q.get('identifier')?.trim() || undefined;
  if (identifier !== undefined) {
    // 互斥判定看**原始传参**（空串除外）：解析后的 filters.userId 对畸形值
    // （'abc'/0）已塌成 undefined，用它判定会漏拒 userId=abc&identifier=x，
    // 与 logs.ts（NaN 仍算已传）口径不一致。
    const rawUserId = q.get('userId')?.trim() || undefined;
    if (rawUserId !== undefined) {
      return { filters, q, error: 'userId 与 identifier 不能同时传入' };
    }
    filters.userId = (await getUserIdByIdentifier(identifier)) ?? 0;
  }
  const auth: AuthContext | undefined = c.get('auth');
  if (auth?.adminRole === 'user') filters.userId = auth.userId;
  if (auth?.adminRole === 'group_admin') filters.groupIds = auth.adminGroupIds ?? [];
  return { filters, q };
}

const EMPTY_SOURCE: FilterSource = { get: () => undefined, getArray: () => undefined };

function parseGranularity(raw: string | undefined): 'hour' | 'day' | 'week' | 'month' {
  return raw === 'hour' || raw === 'week' || raw === 'month' ? raw : 'day';
}

// 本组全部端点支持 GET（query）与 POST（JSON body，WAF 友好）双方法，参数
// 同名同义（见 utils/filter-source.ts）；POST 查询对 readonly 对接密钥放行
// （middleware/admin-auth.ts 的 QUERY_POST_ENDPOINTS）。
function dualMethod(path: string, handler: (c: import('hono').Context) => Promise<Response>) {
  adminReports.get(path, handler);
  adminReports.post(path, handler);
}

// GET/POST /admin/reports/overview - KPI summary for the current filter
dualMethod('/overview', async (c) => {
  const { filters, error } = await scopedReportFilters(c);
  if (error) return c.json({ error }, 400);
  const data = await getReportOverview(filters);
  return c.json({ data });
});

// GET/POST /admin/reports/trends - time series (?granularity=hour|day|week|month)
dualMethod('/trends', async (c) => {
  const { filters, q, error } = await scopedReportFilters(c);
  if (error) return c.json({ error }, 400);
  const granularity = parseGranularity(q?.get('granularity'));
  const data = await getReportTrends({ ...filters, granularity });
  return c.json({ data });
});

// GET/POST /admin/reports/by-model - token/request totals grouped by model
dualMethod('/by-model', async (c) => {
  const { filters, error } = await scopedReportFilters(c);
  if (error) return c.json({ error }, 400);
  const data = await getReportByModel(filters);
  return c.json({ data });
});

// GET/POST /admin/reports/by-provider - token/request totals grouped by provider
dualMethod('/by-provider', async (c) => {
  const { filters, error } = await scopedReportFilters(c);
  if (error) return c.json({ error }, 400);
  const data = await getReportByProvider(filters);
  return c.json({ data });
});

// GET/POST /admin/reports/by-status - request counts grouped by status-code class
dualMethod('/by-status', async (c) => {
  const { filters, error } = await scopedReportFilters(c);
  if (error) return c.json({ error }, 400);
  const data = await getReportByStatus(filters);
  return c.json({ data });
});
