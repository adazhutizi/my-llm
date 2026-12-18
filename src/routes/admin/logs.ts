import { Hono } from 'hono';
import {
  listRequestLogs,
  getRequestDetail,
  getRequestLogOwnerId,
  getLogFilterOptions,
  runLogArchive,
} from '../../db/repositories/logs.js';
import { GatewayError } from '../../utils/errors.js';
import { generateLogSummary, getCachedSummary } from '../../services/log-summary.js';
import { isScopedViewerRole, userInGroups } from '../../middleware/admin-auth.js';
import { getUserIdByIdentifier } from '../../db/repositories/users.js';
import { readFilterSource } from '../../utils/filter-source.js';
import type { AuthContext } from '../../middleware/auth.js';

export const adminLogs = new Hono();

/**
 * 受限查看者的查询范围收口（单一真相源）：
 * - 密钥登录（role='user'）：强制 userId=自己——覆盖（而非合并）客户端传参，
 *   防止换参数越权看别人日志。
 * - 分组管理员（role='group_admin'）：强制 groupIds=辖管分组——**注入而非覆
 *   盖**客户端传参：成员子查询与其它过滤（userId/apiKeyId/groupId…）AND 交
 *   集，传别人的 id 只会得到空结果，无法越权。
 * 管理员 token 两者均 undefined，路由行为不变。
 */
function scopedViewerFilters(auth: AuthContext | undefined): {
  userId?: number;
  groupIds?: number[];
} {
  if (!auth || !isScopedViewerRole(auth.adminRole)) return {};
  if (auth.adminRole === 'user') return { userId: auth.userId };
  return { groupIds: auth.adminGroupIds ?? [] };
}

/**
 * 详情/小结的归属校验：该行不属于此查看者的范围（或无主/不存在）→ true
 * （应拒绝）。分组管理员按日志 owner 的 users.group_id ∈ 辖组实时判定。
 */
async function logNotOwnedByScopedViewer(
  auth: AuthContext | undefined,
  requestId: string,
): Promise<boolean> {
  if (!auth || !isScopedViewerRole(auth.adminRole)) return false;
  const ownerId = await getRequestLogOwnerId(requestId);
  if (auth.adminRole === 'user') return ownerId !== auth.userId;
  if (ownerId == null) return true; // 无主日志（dedicated/admin key）
  return !(await userInGroups(ownerId, auth.adminGroupIds ?? []));
}

// GET /admin/logs - query request logs with filters
// GET（query）/ POST（JSON body，WAF 友好，见 utils/filter-source.ts）双方法，
// 参数同名同义；POST 查询对 readonly 对接密钥放行（QUERY_POST_ENDPOINTS）。
async function listLogsHandler(c: import('hono').Context) {
  const q = await readFilterSource(c);
  if (q === null) return c.json({ error: 'Invalid JSON body' }, 400);
  const page = Number(q.get('page') ?? 1);
  const pageSize = Number(q.get('pageSize') ?? 20);

  const apiKeyId = q.get('apiKeyId') ? Number(q.get('apiKeyId')) : undefined;
  const appId = q.get('appId') ? Number(q.get('appId')) : undefined;
  // identifier → userId 换算（外部系统对接，2026-12）：identifier 是对外唯一
  // 锚点；与 userId 互斥（同传 400）；找不到 → 0 哨兵恒空（统计语义）。
  const identifier = q.get('identifier')?.trim() || undefined;
  let queryUserId = q.get('userId') ? Number(q.get('userId')) : undefined;
  if (identifier !== undefined) {
    if (queryUserId !== undefined) {
      return c.json({ error: 'userId 与 identifier 不能同时传入' }, 400);
    }
    queryUserId = (await getUserIdByIdentifier(identifier)) ?? 0;
  }
  // 受限查看者强制范围（见 scopedViewerFilters）：user 覆盖 userId；group_admin
  // 注入 groupIds（成员子查询与其余过滤 AND 交集，只能收窄）。
  const scope = scopedViewerFilters(c.get('auth'));
  const userId = scope.userId ?? queryUserId;
  const groupId = q.get('groupId') ? Number(q.get('groupId')) : undefined;
  const model = q.get('model') || undefined;
  const statusCode = q.get('statusCode') ? Number(q.get('statusCode')) : undefined;
  const appUserId = q.get('appUserId') || undefined;
  const featureId = q.get('featureId') || undefined;
  const provider = q.get('provider') || undefined;
  const requestPath = q.get('requestPath') || undefined;
  const userAgent = q.get('userAgent') || undefined;
  const startDate = q.get('startDate') ? new Date(q.get('startDate')!) : undefined;
  const endDate = q.get('endDate') ? new Date(q.get('endDate')!) : undefined;
  const hideArchived = q.get('hideArchived') === 'true';

  const result = await listRequestLogs(
    { apiKeyId, appId, userId, groupId, groupIds: scope.groupIds, model, provider, statusCode, appUserId, featureId, requestPath, userAgent, startDate, endDate, hideArchived },
    { page, pageSize },
  );

  return c.json({
    data: result.items,
    pagination: { page, pageSize, total: result.total },
  });
}

adminLogs.get('/', listLogsHandler);
adminLogs.post('/', listLogsHandler);

// GET /admin/logs/filter-options - distinct values for filter dropdowns
adminLogs.get('/filter-options', async (c) => {
  const options = await getLogFilterOptions();
  return c.json({ data: options });
});

// POST /admin/logs/archive - merge agentic loop sessions
// Registered BEFORE GET /:requestId so the literal "archive" segment isn't
// captured as a requestId. Optional body overrides config defaults.
adminLogs.post('/archive', async (c) => {
  let body: { retentionDays?: number; sessionTimeoutMin?: number; batchSize?: number } = {};
  try {
    body = await c.req.json();
  } catch {
    // empty body is fine — fall back to config defaults
  }
  const stats = await runLogArchive({
    retentionDays: typeof body.retentionDays === 'number' ? body.retentionDays : undefined,
    sessionTimeoutMin: typeof body.sessionTimeoutMin === 'number' ? body.sessionTimeoutMin : undefined,
    batchSize: typeof body.batchSize === 'number' ? body.batchSize : undefined,
  });
  return c.json({ data: stats });
});

// POST /admin/logs/:requestId/summary - generate (or return cached) an AI
// summary of a request body. Registered before GET /:requestId to mirror the
// /archive ordering (different HTTP methods, but keep literal segments ahead of
// the :requestId param route). Body { force?: boolean } bypasses the cache.
adminLogs.post('/:requestId/summary', async (c) => {
  const requestId = c.req.param('requestId');
  if (!requestId) {
    return c.json({ error: 'requestId is required' }, 400);
  }
  // 密钥登录只能给自己的日志生成小结（404 不透露别人 requestId 的存在性）。
  if (await logNotOwnedByScopedViewer(c.get('auth'), requestId)) {
    return c.json({ error: 'Request not found' }, 404);
  }
  let body: { force?: boolean } = {};
  try {
    body = await c.req.json();
  } catch {
    // empty body is fine — cached or fresh generation without force
  }
  try {
    const result = await generateLogSummary(c, requestId, body.force === true);
    return c.json({ data: result });
  } catch (err) {
    if (err instanceof GatewayError) {
      return c.json({ error: { message: err.message, type: err.code } }, err.statusCode);
    }
    return c.json({ error: { message: '生成小结失败' } }, 500);
  }
});

// GET /admin/logs/:requestId - get full request detail
adminLogs.get('/:requestId', async (c) => {
  const requestId = c.req.param('requestId');
  if (!requestId) {
    return c.json({ error: 'requestId is required' }, 400);
  }
  // 密钥登录只能看自己的日志详情（含明文请求头），越权 requestId 按 404 处理。
  if (await logNotOwnedByScopedViewer(c.get('auth'), requestId)) {
    return c.json({ error: 'Request not found' }, 404);
  }

  const detail = await getRequestDetail(requestId);
  if (!detail) {
    return c.json({ error: 'Request detail not found' }, 404);
  }

  // Attach a cached AI summary if one exists so the detail dialog renders it
  // without a second round-trip; null when none has been generated yet.
  const aiSummary = await getCachedSummary(requestId);
  return c.json({ data: { ...detail, aiSummary } });
});
