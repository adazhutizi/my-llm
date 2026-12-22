import { Hono } from 'hono';
import {
  getReportOverview,
  getReportTrends,
  getReportByModel,
  getReportByProvider,
  getReportByStatus,
  getReportCostByModel,
  getReportCostTrendRows,
} from '../../db/repositories/reports.js';
import type { ReportFilters } from '../../db/repositories/reports.js';
import { computeModelCost, loadModelPricingMap } from '../../services/model-pricing.js';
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

// GET/POST /admin/reports/cost - 预估费用（虚拟模型价格 × 用量）
// 分币种小计、不折算（用户决策）：totals 给 CNY/USD 两个原币合计，模型
// 明细只带原币金额；价格相乘在 JS 侧（价目表 virtual_models.pricing），
// repo 只出分组用量。未配置价格的模型进 unpriced 提示，不进总额。
dualMethod('/cost', async (c) => {
  const { filters, q, error } = await scopedReportFilters(c);
  if (error) return c.json({ error }, 400);
  const granularity = parseGranularity(q?.get('granularity'));

  const [pricingMap, byModelRows, trendRows] = await Promise.all([
    loadModelPricingMap(),
    getReportCostByModel(filters),
    getReportCostTrendRows({ ...filters, granularity }),
  ]);

  const totals: { CNY: number; USD: number } = { CNY: 0, USD: 0 };
  const byModel: Array<Record<string, unknown>> = [];
  const unpriced: Array<Record<string, unknown>> = [];

  for (const row of byModelRows) {
    const pricing = row.model ? pricingMap.get(row.model) ?? null : null;
    if (!pricing) {
      unpriced.push({
        model: row.model,
        totalRequests: row.totalRequests,
        totalTokens:
          row.totalPromptTokens + row.totalCompletionTokens +
          row.totalCacheReadTokens + row.totalCacheCreationTokens,
      });
      continue;
    }
    const cost = computeModelCost(pricing, {
      promptTokens: row.totalPromptTokens,
      completionTokens: row.totalCompletionTokens,
      cacheReadTokens: row.totalCacheReadTokens,
      cacheCreationTokens: row.totalCacheCreationTokens,
      imageCount: row.totalImages,
    });
    totals[pricing.currency] += cost;
    byModel.push({ ...row, currency: pricing.currency, cost });
  }

  // 趋势：价格化 (桶,模型) 行后按桶聚合成每桶 {cny, usd}。Map 保持插入序，
  // 行按 timeBucket 排序所以桶序有序；未计价模型的行不进趋势（与总额口径一致）。
  const trendMap = new Map<string, { cny: number; usd: number }>();
  for (const row of trendRows) {
    const pricing = row.model ? pricingMap.get(row.model) ?? null : null;
    if (!pricing) continue;
    const cost = computeModelCost(pricing, {
      promptTokens: row.totalPromptTokens,
      completionTokens: row.totalCompletionTokens,
      cacheReadTokens: row.totalCacheReadTokens,
      cacheCreationTokens: row.totalCacheCreationTokens,
      imageCount: row.totalImages,
    });
    const bucket = trendMap.get(row.timeBucket) ?? { cny: 0, usd: 0 };
    if (pricing.currency === 'CNY') bucket.cny += cost;
    else bucket.usd += cost;
    trendMap.set(row.timeBucket, bucket);
  }
  const trends = Array.from(trendMap.entries(), ([timeBucket, v]) => ({
    timeBucket,
    cny: v.cny,
    usd: v.usd,
  }));

  return c.json({ data: { totals, byModel, unpriced, trends } });
});
