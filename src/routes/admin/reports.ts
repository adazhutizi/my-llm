import { Hono } from 'hono';
import {
  getReportOverview,
  getReportTrends,
  getReportByModel,
  getReportByProvider,
  getReportByStatus,
} from '../../db/repositories/reports.js';
import type { ReportFilters } from '../../db/repositories/reports.js';
import type { AuthContext } from '../../middleware/auth.js';

export const adminReports = new Hono();

// Parse the shared log-filter query params (same vocabulary as GET /admin/logs)
// into a ReportFilters object. Numbers use `Number(...) || undefined` so a
// malformed value collapses to undefined (and 0 never occurs for these ids).
function parseReportFilters(c: {
  req: { query: (name: string) => string | undefined };
}): ReportFilters {
  const q = c.req.query.bind(c.req);
  return {
    apiKeyId: Number(q('apiKeyId')) || undefined,
    appId: Number(q('appId')) || undefined,
    userId: Number(q('userId')) || undefined,
    groupId: Number(q('groupId')) || undefined,
    statusCode: Number(q('statusCode')) || undefined,
    model: q('model') || undefined,
    provider: q('provider') || undefined,
    appUserId: q('appUserId') || undefined,
    featureId: q('featureId') || undefined,
    requestPath: q('requestPath') || undefined,
    userAgent: q('userAgent') || undefined,
    startDate: q('startDate') ? new Date(q('startDate')!) : undefined,
    endDate: q('endDate') ? new Date(q('endDate')!) : undefined,
    hideArchived: q('hideArchived') === 'true',
  };
}

/**
 * 受限查看者的报表范围收口（5 个端点共用）：
 * - 密钥登录（role='user'）：userId 钉在该用户（覆盖而非合并客户端传参）。
 * - 分组管理员（role='group_admin'）：groupIds 钉在辖管分组（**注入**成员
 *   子查询，与客户端其它过滤 AND 交集——传别人的 userId 只会空结果）。
 * 管理员 token 原样透传解析结果。
 */
function scopedReportFilters(c: { get: (key: 'auth') => AuthContext | undefined } & Parameters<typeof parseReportFilters>[0]): ReportFilters {
  const filters = parseReportFilters(c);
  const auth = c.get('auth');
  if (auth?.adminRole === 'user') filters.userId = auth.userId;
  if (auth?.adminRole === 'group_admin') filters.groupIds = auth.adminGroupIds ?? [];
  return filters;
}

function parseGranularity(raw: string | undefined): 'hour' | 'day' | 'week' | 'month' {
  return raw === 'hour' || raw === 'week' || raw === 'month' ? raw : 'day';
}

// GET /admin/reports/overview - KPI summary for the current filter
adminReports.get('/overview', async (c) => {
  const data = await getReportOverview(scopedReportFilters(c));
  return c.json({ data });
});

// GET /admin/reports/trends - time series (?granularity=hour|day|week|month)
adminReports.get('/trends', async (c) => {
  const filters = scopedReportFilters(c);
  const granularity = parseGranularity(c.req.query('granularity'));
  const data = await getReportTrends({ ...filters, granularity });
  return c.json({ data });
});

// GET /admin/reports/by-model - token/request totals grouped by model
adminReports.get('/by-model', async (c) => {
  const data = await getReportByModel(scopedReportFilters(c));
  return c.json({ data });
});

// GET /admin/reports/by-provider - token/request totals grouped by provider
adminReports.get('/by-provider', async (c) => {
  const data = await getReportByProvider(scopedReportFilters(c));
  return c.json({ data });
});

// GET /admin/reports/by-status - request counts grouped by status-code class
adminReports.get('/by-status', async (c) => {
  const data = await getReportByStatus(scopedReportFilters(c));
  return c.json({ data });
});
