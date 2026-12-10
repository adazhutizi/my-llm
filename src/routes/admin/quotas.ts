import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { getDb } from '../../db/index.js';
import { apiKeys, users, apps } from '../../db/schema.js';
import {
  sumTokensUsed,
  getRateLimitConfig,
  getUsageByModelForKey,
  getDayStart,
  getMonthStart,
  getPrevMonthStart,
  type QuotaTargetType,
} from '../../services/quota.js';
import { parseModelPolicy } from '../../services/model-policy.js';
import { isScopedViewerRole, scopedViewerOwnsKey, userInGroups } from '../../middleware/admin-auth.js';

export const adminQuotas = new Hono();

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Normalise the URL param to our internal type + DB table.
 * Accepts: api_keys, users, apps (plural to match REST convention).
 */
function resolveTarget(param: string): {
  type: QuotaTargetType;
  table: typeof apiKeys | typeof users | typeof apps;
} | null {
  switch (param) {
    case 'api_keys': return { type: 'api_key', table: apiKeys };
    case 'users':    return { type: 'user',    table: users };
    case 'apps':     return { type: 'app',     table: apps };
    default: return null;
  }
}

// ── POST /:type/:id/restore ─────────────────────────────────────────────────

adminQuotas.post('/:type/:id/restore', async (c) => {
  const typeParam = c.req.param('type');
  const id = Number(c.req.param('id'));

  if (!Number.isInteger(id) || id <= 0) {
    return c.json({ error: 'invalid_id' }, 400);
  }

  const resolved = resolveTarget(typeParam);
  if (!resolved) {
    return c.json({ error: 'invalid_type', valid: ['api_keys', 'users', 'apps'] }, 400);
  }

  const db = getDb();
  const [target] = await db
    .select()
    .from(resolved.table)
    .where(eq(resolved.table.id, id))
    .limit(1);

  if (!target) {
    return c.json({ error: 'not_found', type: resolved.type, id }, 404);
  }

  if (target.status !== 'quota_exceeded') {
    return c.json({
      error: 'not_quota_exceeded',
      currentStatus: target.status,
    }, 400);
  }

  await db
    .update(resolved.table)
    .set({ status: 'active' })
    .where(eq(resolved.table.id, id));

  return c.json({
    success: true,
    type: resolved.type,
    id,
    previousStatus: 'quota_exceeded',
    newStatus: 'active',
  });
});

// ── GET /quotas/:type/:id ───────────────────────────────────────────────────

adminQuotas.get('/quotas/:type/:id', async (c) => {
  const typeParam = c.req.param('type');
  const id = Number(c.req.param('id'));

  if (!Number.isInteger(id) || id <= 0) {
    return c.json({ error: 'invalid_id' }, 400);
  }

  const resolved = resolveTarget(typeParam);
  if (!resolved) {
    return c.json({ error: 'invalid_type', valid: ['api_keys', 'users', 'apps'] }, 400);
  }

  // 受限查看者只读查看范围内目标的配额：api_keys 类型走行级归属校验（查到
  // target 后 → 404）；users 类型对两类查看者开放——user=查自己（侧栏配额
  // 进度条与「配额信息」只读对话框的数据源，见下方归属收口）、group_admin=
  // 概览页配额卡片的用户数据源（归属=目标用户是辖组成员）；apps 类型属
  // 范围外 → 403。管理员 token 不受影响。
  const auth = c.get('auth');
  const quotaViewerAllowed =
    resolved.type === 'api_key' ||
    (resolved.type === 'user' && isScopedViewerRole(auth?.adminRole));
  if (isScopedViewerRole(auth?.adminRole) && !quotaViewerAllowed) {
    const hint =
      auth!.adminRole === 'user'
        ? '密钥登录账户仅可查看自己密钥与账号的配额'
        : '分组管理员仅可查看所辖分组成员密钥与用户的配额';
    return c.json({ error: hint }, 403);
  }

  const db = getDb();

  // Load target for status
  const [target] = await db
    .select()
    .from(resolved.table)
    .where(eq(resolved.table.id, id))
    .limit(1);

  if (!target) {
    return c.json({ error: 'not_found', type: resolved.type, id }, 404);
  }
  if (resolved.type === 'api_key') {
    // 密钥归属：user=自己的 key，group_admin=辖组成员的 key。越权 404
    // （不透露存在性）。
    if (!(await scopedViewerOwnsKey(auth, (target as typeof apiKeys.$inferSelect).userId ?? null))) {
      return c.json({ error: 'not_found', type: resolved.type, id }, 404);
    }
  } else if (auth?.adminRole === 'user') {
    // users 类型 + user：只能查自己（侧栏今日配额进度条与「配额信息」只读
    // 对话框的数据源），越权 404（同口径不透露存在性）。
    if (target.id !== auth!.userId) {
      return c.json({ error: 'not_found', type: resolved.type, id }, 404);
    }
  } else if (isScopedViewerRole(auth?.adminRole)) {
    // users 类型 + group_admin（中间层已保证唯一组合）：目标用户必须是
    // 辖组成员，越权 404（同口径不透露存在性）。
    if (!(await userInGroups(target.id, auth!.adminGroupIds ?? []))) {
      return c.json({ error: 'not_found', type: resolved.type, id }, 404);
    }
  }

  // Load rate limit config
  const limit = await getRateLimitConfig(resolved.type, id);

  // Load current usage. lastMonth is the full previous natural month
  // [prevMonthStart, monthStart) — a settled historical figure shown on the
  // dashboard for month-over-month comparison (no percentage: last month has
  // no live limit to measure against).
  const [dailyUsed, monthlyUsed, lastMonthUsed] = await Promise.all([
    sumTokensUsed({ type: resolved.type, id }, getDayStart()),
    sumTokensUsed({ type: resolved.type, id }, getMonthStart()),
    sumTokensUsed({ type: resolved.type, id }, getPrevMonthStart(), getMonthStart()),
  ]);

  const limits: Record<string, number | null> = {
    dailyTokens: limit?.dailyTokens ?? null,
    monthlyTokens: limit?.monthlyTokens ?? null,
  };

  const todayUsage: { tokens: number; percentage?: number } = { tokens: dailyUsed };
  if (limit?.dailyTokens != null && limit.dailyTokens > 0) {
    todayUsage.percentage = Math.round((dailyUsed / limit.dailyTokens) * 100);
  }

  const monthUsage: { tokens: number; percentage?: number } = { tokens: monthlyUsed };
  if (limit?.monthlyTokens != null && limit.monthlyTokens > 0) {
    monthUsage.percentage = Math.round((monthlyUsed / limit.monthlyTokens) * 100);
  }

  // API keys additionally expose their per-model policy + per-model usage —
  // the data behind the admin "模型限制" dialog. Models listed = every model
  // with a configured limit ∪ every model the key actually used this month.
  let modelPolicy: ReturnType<typeof parseModelPolicy> = null;
  let modelUsage: Array<{ model: string; limits: Record<string, number | null>; todayTokens: number; monthTokens: number }> = [];
  if (resolved.type === 'api_key') {
    // resolveTarget's table union types `target` to the common columns, so
    // narrow here — the row provably came from api_keys in this branch.
    modelPolicy = parseModelPolicy((target as typeof apiKeys.$inferSelect).permissions);
    const usageByModel = await getUsageByModelForKey(id);

    const seen = new Set<string>([
      ...(modelPolicy?.limits ? Object.keys(modelPolicy.limits) : []),
      ...usageByModel.map((row) => row.model),
    ]);
    modelUsage = [...seen].sort().map((model) => {
      const usage = usageByModel.find((row) => row.model === model);
      const modelLimit = modelPolicy?.limits?.[model];
      return {
        model,
        limits: {
          dailyTokens: modelLimit?.dailyTokens ?? null,
          monthlyTokens: modelLimit?.monthlyTokens ?? null,
        },
        todayTokens: usage?.todayTokens ?? 0,
        monthTokens: usage?.monthTokens ?? 0,
      };
    });
  }

  return c.json({
    type: resolved.type,
    id,
    status: target.status,
    limits,
    usage: {
      today: todayUsage,
      month: monthUsage,
      lastMonth: { tokens: lastMonthUsed },
    },
    ...(resolved.type === 'api_key' ? { modelPolicy, models: modelUsage } : {}),
  });
});
