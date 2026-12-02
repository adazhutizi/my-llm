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
import type { AuthContext } from '../../middleware/auth.js';

export const adminLogs = new Hono();

/**
 * 密钥登录（role='user'）时强制把查询范围钉在该用户：覆盖（而非合并）客户端
 * 传入的 userId 过滤，防止换参数越权看别人日志。管理员 token 返回 undefined，
 * 路由行为不变。单一真相源：所有受限端点都经此收口。
 */
function scopedUserId(auth: AuthContext | undefined): number | undefined {
  return auth?.adminRole === 'user' ? auth.userId : undefined;
}

/** 详情/小结的归属校验：该行不属于此用户（或无主/不存在）→ true（应拒绝）。 */
async function logNotOwnedByScopedUser(
  auth: AuthContext | undefined,
  requestId: string,
): Promise<boolean> {
  if (auth?.adminRole !== 'user') return false;
  const ownerId = await getRequestLogOwnerId(requestId);
  return ownerId !== auth.userId;
}

// GET /admin/logs - query request logs with filters
adminLogs.get('/', async (c) => {
  const page = Number(c.req.query('page') ?? 1);
  const pageSize = Number(c.req.query('pageSize') ?? 20);

  const apiKeyId = c.req.query('apiKeyId') ? Number(c.req.query('apiKeyId')) : undefined;
  const appId = c.req.query('appId') ? Number(c.req.query('appId')) : undefined;
  // 密钥登录强制覆盖：scoped 值优先于客户端传参（传别人的 userId 无效）。
  const userId = scopedUserId(c.get('auth'))
    ?? (c.req.query('userId') ? Number(c.req.query('userId')) : undefined);
  const groupId = c.req.query('groupId') ? Number(c.req.query('groupId')) : undefined;
  const model = c.req.query('model') || undefined;
  const statusCode = c.req.query('statusCode') ? Number(c.req.query('statusCode')) : undefined;
  const appUserId = c.req.query('appUserId') || undefined;
  const featureId = c.req.query('featureId') || undefined;
  const provider = c.req.query('provider') || undefined;
  const requestPath = c.req.query('requestPath') || undefined;
  const userAgent = c.req.query('userAgent') || undefined;
  const startDate = c.req.query('startDate') ? new Date(c.req.query('startDate')!) : undefined;
  const endDate = c.req.query('endDate') ? new Date(c.req.query('endDate')!) : undefined;
  const hideArchived = c.req.query('hideArchived') === 'true';

  const result = await listRequestLogs(
    { apiKeyId, appId, userId, groupId, model, provider, statusCode, appUserId, featureId, requestPath, userAgent, startDate, endDate, hideArchived },
    { page, pageSize },
  );

  return c.json({
    data: result.items,
    pagination: { page, pageSize, total: result.total },
  });
});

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
  if (await logNotOwnedByScopedUser(c.get('auth'), requestId)) {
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
  if (await logNotOwnedByScopedUser(c.get('auth'), requestId)) {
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
