import { Hono } from 'hono';
import { eq, and, or, inArray, isNotNull, sql } from 'drizzle-orm';
import { getDb } from '../../db/index.js';
import { apiKeys, users, apps, rateLimits } from '../../db/schema.js';
import {
  sumTokensUsed,
  sumTokensUsedByTarget,
  getRateLimitConfig,
  getUsageByModelForKey,
  getDayStart,
  getMonthStart,
  getPrevMonthStart,
  getDayReset,
  getMonthReset,
  diagnoseQuotaWindows,
  type QuotaTargetType,
  type QuotaWindowDiagnosis,
} from '../../services/quota.js';
import { parseModelPolicy } from '../../services/model-policy.js';
import {
  getQuotaBoost,
  setQuotaBoost,
  clearQuotaBoost,
  normalizeBoostWindow,
  boostStatus,
  type QuotaBoostConfig,
} from '../../services/quota-boost.js';
import { isScopedViewerRole, scopedViewerOwnsKey, userInGroups } from '../../middleware/admin-auth.js';

export const adminQuotas = new Hono();

// ── 超限窗口文案（restore 409 与 GET exceededWindows 共用）───────────────────

const WINDOW_LABEL: Record<QuotaWindowDiagnosis['window'], string> = {
  daily: '日配额',
  monthly: '月配额',
};

function formatBeijing(iso: string): string {
  // resetsAt 是 UTC ISO——先位移 +8 再截串，显示的才是北京壁钟时刻
  // （直接截 UTC 串会把恢复时间标错 8 小时）。中国无夏令时，固定位移安全。
  const bj = new Date(new Date(iso).getTime() + 8 * 60 * 60 * 1000).toISOString();
  return `${bj.slice(0, 10)} ${bj.slice(11, 16)}（北京）`;
}

function describeWindow(w: QuotaWindowDiagnosis): string {
  return `${WINDOW_LABEL[w.window]} ${w.used.toLocaleString()} / ${w.limit.toLocaleString()}（将于 ${formatBeijing(w.resetsAt)} 自动恢复）`;
}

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

// ── GET /quotas/overview ─────────────────────────────────────────────────────
// 概览页配额卡片的批量数据源（2026-12）：一次返回所有配了日/月限额的实体及
// 三窗口（今日/本月/上月）用量，取代前端逐实体 GET /quotas/:type/:id 的
// N+1（150 个请求 × 各 3 个 SUM 查询挤 10 连接池 ≈ 10s → 1 请求 ~7 查询
// <0.5s）。卡片候选 = rate_limits 里配了限额的全部实体——不再受列表接口
// pageSize=50 截断（生产 71 用户/131 密钥时，早期实体被 created_at DESC
// 分页静默挤出概览页，李锦良案例）。
// 本路由是两段字面量，必须注册在 GET /quotas/:type/:id 之前才能命中
// （hono 按注册顺序匹配，':type' 会捕获 'overview'）。
adminQuotas.get('/quotas/overview', async (c) => {
  const auth = c.get('auth');
  const role = auth?.adminRole;

  // 密钥登录 user 无概览页（AppLayout 重定向 /api-keys，侧栏进度条走单实体
  // 端点不受影响）。VIEWER_ALLOWED 的 /admin/quotas 前缀 GET 规则会放行
  // user，这里显式拒——批量端点返回全量实体配额，不属于「查自己」范围。
  if (role === 'user') {
    return c.json({ error: '密钥登录账户无概览页' }, 403);
  }

  // group_admin 收口到辖组成员：users 按分组过滤、api_keys 按属主是否成员
  // 过滤、apps 不返回（应用不属分组成员数据，与前端旧口径一致）。
  const groupIds = role === 'group_admin' ? auth!.adminGroupIds ?? [] : undefined;

  const db = getDb();

  // 1. 全部配了限额的行（行数 = 配额实体数，百级；global 行 target_id 为
  //    NULL，跳过——它没有实体卡片）。
  const limitRows = await db
    .select({
      targetType: rateLimits.targetType,
      targetId: rateLimits.targetId,
      dailyTokens: rateLimits.dailyTokens,
      monthlyTokens: rateLimits.monthlyTokens,
    })
    .from(rateLimits)
    .where(or(isNotNull(rateLimits.dailyTokens), isNotNull(rateLimits.monthlyTokens)));

  const idsByType: Record<'user' | 'api_key' | 'app', number[]> = {
    user: [], api_key: [], app: [],
  };
  const limitsById: Record<'user' | 'api_key' | 'app', Map<number, { dailyTokens: number | null; monthlyTokens: number | null }>> = {
    user: new Map(), api_key: new Map(), app: new Map(),
  };
  for (const row of limitRows) {
    if (row.targetType === 'global' || row.targetId == null) continue;
    idsByType[row.targetType].push(row.targetId);
    limitsById[row.targetType].set(row.targetId, {
      dailyTokens: row.dailyTokens,
      monthlyTokens: row.monthlyTokens,
    });
  }

  // 2. 身份信息（名称/分组）。rate_limits 行指向的实体可能已删除——身份
  //    查不到即不返回该卡片（悬空配额行留在表里无害）。
  //    group_admin 的 api_keys 过滤需要成员 id 集（空辖组 → 恒空，不发查询）。
  let memberIds: number[] | undefined;
  if (groupIds !== undefined && idsByType.api_key.length > 0) {
    if (groupIds.length === 0) {
      memberIds = [];
    } else {
      const memberRows = await db
        .select({ id: users.id })
        .from(users)
        .where(inArray(users.groupId, groupIds));
      memberIds = memberRows.map((r) => r.id);
    }
  }

  const userRows = idsByType.user.length
    ? await db
        .select({ id: users.id, username: users.username, groupId: users.groupId })
        .from(users)
        .where(
          and(
            inArray(users.id, idsByType.user),
            // group_admin：只保留辖组成员（成员换组即时生效，无快照）
            groupIds === undefined
              ? undefined
              : groupIds.length === 0
                ? sql`false`
                : inArray(users.groupId, groupIds),
          ),
        )
    : [];

  const keyRows =
    idsByType.api_key.length && memberIds !== undefined && memberIds.length === 0
      ? // group_admin 无辖组成员 → 恒空（inArray(col, []) 不可靠，显式短路）
        []
      : idsByType.api_key.length
        ? await db
            .select({ id: apiKeys.id, name: apiKeys.name })
            .from(apiKeys)
            .where(
              and(
                inArray(apiKeys.id, idsByType.api_key),
                memberIds === undefined
                  ? undefined
                  : inArray(apiKeys.userId, memberIds),
              ),
            )
        : [];

  // apps：group_admin 不返回（见上）；管理员原样。
  const appRows =
    groupIds !== undefined
      ? []
      : idsByType.app.length
        ? await db
            .select({ id: apps.id, name: apps.name })
            .from(apps)
            .where(inArray(apps.id, idsByType.app))
        : [];

  // 3. 三类型批量用量（各一个 CASE 聚合查询，并行）。
  const [usageByUser, usageByKey, usageByApp] = await Promise.all([
    sumTokensUsedByTarget('user'),
    sumTokensUsedByTarget('api_key'),
    sumTokensUsedByTarget('app'),
  ]);

  const NO_USAGE = { today: 0, month: 0, lastMonth: 0 };
  const assemble = (
    rows: Array<{ id: number }>,
    type: 'user' | 'api_key' | 'app',
    usage: Map<number, { today: number; month: number; lastMonth: number }>,
    nameOf: (row: { id: number }) => string,
    extra?: (row: { id: number }) => Record<string, unknown>,
  ) =>
    rows.map((row) => ({
      id: row.id,
      name: nameOf(row),
      ...(extra ? extra(row) : {}),
      limits: limitsById[type].get(row.id) ?? { dailyTokens: null, monthlyTokens: null },
      usage: usage.get(row.id) ?? NO_USAGE,
    }));

  return c.json({
    data: {
      users: assemble(userRows, 'user', usageByUser, (r) => {
        const row = r as { id: number; username: string; groupId: number | null };
        return row.username;
      }, (r) => {
        const row = r as { id: number; username: string; groupId: number | null };
        return { groupId: row.groupId };
      }),
      apiKeys: assemble(keyRows, 'api_key', usageByKey, (r) => (r as { id: number; name: string }).name),
      apps: assemble(appRows, 'app', usageByApp, (r) => (r as { id: number; name: string }).name),
    },
  });
});

// ── POST /quotas/:type/:id/temp-limit（临时额度，2026-12）───────────────────
// 管理员为实体临时提高日/月 Token 上限：不改动 rate_limits 原行，配置只存
// Redis（TTL=截止+24h 自动清理）。覆盖语义：再次设置即替换整份配置。
// 生效窗口以北京自然天为粒度（startAt=当日 00:00、expiresAt=当日 24:00），
// 快捷档位（一天/一周等）由前端按「北京今天 + N 天」换算成日期提交。
// viewer 写方法在 adminAuth 中间件层即拒（/admin/quotas 白名单 GET-only）。
adminQuotas.post('/quotas/:type/:id/temp-limit', async (c) => {
  const typeParam = c.req.param('type');
  const id = Number(c.req.param('id'));

  if (!Number.isInteger(id) || id <= 0) {
    return c.json({ error: 'invalid_id' }, 400);
  }
  const resolved = resolveTarget(typeParam);
  if (!resolved) {
    return c.json({ error: 'invalid_type', valid: ['api_keys', 'users', 'apps'] }, 400);
  }

  let body: Record<string, unknown>;
  try {
    body = (await c.req.json()) as Record<string, unknown>;
  } catch {
    return c.json({ error: '请求体须为 JSON' }, 400);
  }

  // 额度字段：至少一个、正整数（空 = 该窗口不覆盖，仍按原值）
  const rawDaily = body.dailyTokens;
  const rawMonthly = body.monthlyTokens;
  const dailyTokens =
    rawDaily == null ? null : Number(rawDaily);
  const monthlyTokens =
    rawMonthly == null ? null : Number(rawMonthly);
  for (const [label, v] of [['dailyTokens', dailyTokens], ['monthlyTokens', monthlyTokens]] as const) {
    if (v != null && (!Number.isSafeInteger(v) || v <= 0)) {
      return c.json({ error: `${label} 须为正整数` }, 400);
    }
  }
  if (dailyTokens == null && monthlyTokens == null) {
    return c.json({ error: 'dailyTokens 与 monthlyTokens 至少填一项' }, 400);
  }

  // 生效窗口（北京自然天归一 + 校验）
  const expiresAt = typeof body.expiresAt === 'string' ? body.expiresAt : '';
  const startAt = typeof body.startAt === 'string' ? body.startAt : null;
  const window = normalizeBoostWindow(startAt, expiresAt);
  if (!window.ok) {
    return c.json({ error: window.error }, 400);
  }

  const note = typeof body.note === 'string' ? body.note.trim().slice(0, 200) || null : null;

  const db = getDb();
  const [target] = await db
    .select()
    .from(resolved.table)
    .where(eq(resolved.table.id, id))
    .limit(1);
  if (!target) {
    return c.json({ error: 'not_found', type: resolved.type, id }, 404);
  }

  const cfg: QuotaBoostConfig = {
    dailyTokens,
    monthlyTokens,
    startAt: window.start ? window.start.toISOString() : null,
    expiresAt: window.end.toISOString(),
    note,
    createdAt: new Date().toISOString(),
  };
  await setQuotaBoost(resolved.type, id, cfg);

  return c.json({ success: true, tempLimit: { ...cfg, status: boostStatus(cfg) } });
});

// ── DELETE /quotas/:type/:id/temp-limit ─────────────────────────────────────
// 手动提前解除临时额度（配额立即回落原值）。幂等：无临时额度也返回成功。
adminQuotas.delete('/quotas/:type/:id/temp-limit', async (c) => {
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

  await clearQuotaBoost(resolved.type, id);
  return c.json({ success: true });
});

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

  // 解封前诊断（2026-12）：某窗口（日/月）当前仍超限时，解封注定无效——
  // 下一个请求的响应后检查会立即再次禁用（张永清案例「解了又封」循环）。
  // 拒绝并给出完整诊断：哪个窗口、用量/限额、自动恢复时刻、下一步指引。
  // 管理员先调高限额（消除超限窗口）再解封即可生效。诊断与 checkQuota/
  // tryRestoreQuota 同口径（DB 准确值、used >= limit），不会被 5s 预检缓存误导。
  const exceeded = await diagnoseQuotaWindows({ type: resolved.type, id });
  if (exceeded.length > 0) {
    return c.json({
      error: `仍有配额窗口超限，解封后会被立即再次禁用：${exceeded.map(describeWindow).join('；')}。请先在配额设置中调高限额再解封，或等待自然恢复`,
      code: 'quota_still_exceeded',
      windows: exceeded,
    }, 409);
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

  // Load rate limit config（经 getRateLimitConfig = 已合并生效中的临时额度：
  // limits/percentage/exceededWindows 均按临时值，用户侧栏与配额对话框展示
  // 「实际未超」；概览批量端点刻意不合并，监控按固定额度显示超载信号）
  const limit = await getRateLimitConfig(resolved.type, id);
  // 固定额度原值（直查 rate_limits 表，绕过合并）：列表页「今日配额」列等
  // 非单实体详情场景按固定额度显示（超固定额度照常红色），临时额度只在
  // 「查特定实体」的展示（配额对话框/用户侧栏）以 effective 呈现。
  const [baseRow] = await db
    .select({ dailyTokens: rateLimits.dailyTokens, monthlyTokens: rateLimits.monthlyTokens })
    .from(rateLimits)
    .where(and(eq(rateLimits.targetType, resolved.type), eq(rateLimits.targetId, id)))
    .limit(1);
  const baseLimits = {
    dailyTokens: baseRow?.dailyTokens ?? null,
    monthlyTokens: baseRow?.monthlyTokens ?? null,
  };
  // 临时额度配置（展示用，含 active/scheduled/expired 状态；编辑表单的
  // 预填数据源是 /admin/rate-limits（直查表 = 原值），不受合并影响）
  const boost = await getQuotaBoost(resolved.type, id);
  const tempLimit = boost
    ? {
        dailyTokens: boost.dailyTokens,
        monthlyTokens: boost.monthlyTokens,
        startAt: boost.startAt,
        expiresAt: boost.expiresAt,
        note: boost.note,
        status: boostStatus(boost),
      }
    : null;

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

  // 超限窗口诊断（与 diagnoseQuotaWindows 同口径，但就地组装——dailyUsed/
  // monthlyUsed 本 handler 已查出，不重复查询）。空数组 = 无超限窗口。
  const exceededWindows: QuotaWindowDiagnosis[] = [];
  if (limit?.dailyTokens != null && dailyUsed >= limit.dailyTokens) {
    exceededWindows.push({
      window: 'daily',
      used: dailyUsed,
      limit: limit.dailyTokens,
      resetsAt: getDayReset().toISOString(),
    });
  }
  if (limit?.monthlyTokens != null && monthlyUsed >= limit.monthlyTokens) {
    exceededWindows.push({
      window: 'monthly',
      used: monthlyUsed,
      limit: limit.monthlyTokens,
      resetsAt: getMonthReset().toISOString(),
    });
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
    baseLimits,
    tempLimit,
    usage: {
      today: todayUsage,
      month: monthUsage,
      lastMonth: { tokens: lastMonthUsed },
    },
    exceededWindows,
    ...(resolved.type === 'api_key' ? { modelPolicy, models: modelUsage } : {}),
  });
});
