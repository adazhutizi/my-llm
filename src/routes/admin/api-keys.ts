import { Hono } from 'hono';
import {
  listApiKeys,
  getApiKeyById,
  revokeApiKey,
  regenerateApiKey,
  deleteApiKey,
  updateApiKey,
  getApiKeySecret,
  providerExists,
  setApiKeyBorrow,
  clearApiKeyBorrow,
  getDedicatedCredentialSnapshot,
  getProviderDefaultKey,
} from '../../db/repositories/api-keys.js';
import { createApiKey, generateApiKey } from '../../services/api-key.js';
import { ModelPolicySchema } from '../../services/model-policy.js';
import { scopedViewerOwnsKey } from '../../middleware/admin-auth.js';
import type { AuthContext } from '../../middleware/auth.js';
import { getLogger } from '../../utils/logger.js';

export const adminApiKeys = new Hono();

/**
 * 受限查看者的密钥列表范围钉死：密钥登录（role='user'）强制 userId=自己
 * （覆盖而非合并客户端传参）；分组管理员（role='group_admin'）强制
 * groupIds=辖管分组（**注入**成员子查询，与客户端其它过滤 AND 交集——传别
 * 人的 userId 只会空结果）。管理员 token 两者均 undefined，行为不变。select
 * 本身脱敏（不含 keySecret/上游凭证明文），受限查看者只能看到只读配置。
 */
function scopedKeyFilters(auth: AuthContext | undefined): {
  userId?: number;
  groupIds?: number[];
} {
  if (!auth) return {};
  if (auth.adminRole === 'user') return { userId: auth.userId };
  if (auth.adminRole === 'group_admin') return { groupIds: auth.adminGroupIds ?? [] };
  return {};
}

/**
 * Validate the modelPolicy key inside a permissions payload. Other
 * permissions keys pass through untouched (forward compatibility), but a
 * present modelPolicy must parse cleanly — persisting malformed policy would
 * make every request on that key fail-open (parseModelPolicy treats bad data
 * as unrestricted), silently discarding the admin's intent.
 * Returns an error message or null when acceptable.
 */
function checkPermissions(permissions: unknown): string | null {
  if (!permissions || typeof permissions !== 'object') return null;
  const modelPolicy = (permissions as Record<string, unknown>).modelPolicy;
  if (modelPolicy === undefined) return null;

  const parsed = ModelPolicySchema.safeParse(modelPolicy);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue.path.length > 0 ? ` at "${issue.path.join('.')}"` : '';
    return `invalid permissions.modelPolicy${path}: ${issue.message}`;
  }
  return null;
}

// GET /admin/api-keys - list API keys
adminApiKeys.get('/', async (c) => {
  const page = Number(c.req.query('page') ?? 1);
  const pageSize = Number(c.req.query('pageSize') ?? 20);

  const mode = c.req.query('mode') as 'user' | 'app' | 'admin' | 'dedicated' | undefined;
  // 受限查看者强制范围（见 scopedKeyFilters）：user 覆盖 userId；group_admin
  // 注入 groupIds（成员子查询与其余过滤 AND 交集，只能收窄）。
  const scope = scopedKeyFilters(c.get('auth'));
  const userId = scope.userId
    ?? (c.req.query('userId') ? Number(c.req.query('userId')) : undefined);
  const groupId = c.req.query('groupId') ? Number(c.req.query('groupId')) : undefined;
  const appId = c.req.query('appId') ? Number(c.req.query('appId')) : undefined;
  const status = c.req.query('status') as 'active' | 'revoked' | 'expired' | 'quota_exceeded' | undefined;
  const search = c.req.query('search')?.trim() || undefined;

  const result = await listApiKeys(
    { mode, userId, groupId, groupIds: scope.groupIds, appId, status, search },
    { page, pageSize },
  );

  return c.json({
    data: result.items,
    pagination: { page, pageSize, total: result.total },
  });
});

// POST /admin/api-keys - create API key
adminApiKeys.post('/', async (c) => {
  let body: Record<string, unknown>;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const mode = body.mode as 'user' | 'app' | 'admin' | 'dedicated' | undefined;
  if (!mode || !['user', 'app', 'admin', 'dedicated'].includes(mode)) {
    return c.json({ error: 'mode is required and must be user, app, admin, or dedicated' }, 400);
  }

  const permissionsError = checkPermissions(body.permissions);
  if (permissionsError) {
    return c.json({ error: permissionsError }, 400);
  }

  const name = (body.name as string) ?? `${mode}-key`;
  const userId = body.userId as number | undefined;
  const appId = body.appId as number | undefined;
  const permissions = body.permissions as Record<string, unknown> | undefined;
  const expiresAt = body.expiresAt ? new Date(body.expiresAt as string) : undefined;
  const providerId = body.providerId as number | undefined;
  // 凭证统一 trim:粘贴极易带入首尾空白(编辑框 type=password 肉眼不可见),
  // 带空白的 Bearer 上游一律拒鉴权——「更换上游密钥后无法使用」的根因之一。
  const upstreamApiKey = (body.upstreamApiKey as string | undefined)?.trim();

  if (mode === 'user' && !userId) {
    return c.json({ error: 'userId is required for user mode keys' }, 400);
  }
  if (mode === 'app' && !appId) {
    return c.json({ error: 'appId is required for app mode keys' }, 400);
  }
  if (mode === 'dedicated') {
    if (!providerId) {
      return c.json({ error: 'providerId is required for dedicated mode keys' }, 400);
    }
    if (!upstreamApiKey) {
      return c.json({ error: 'upstreamApiKey is required for dedicated mode keys' }, 400);
    }
  }

  const result = await createApiKey({
    mode,
    name,
    userId,
    appId,
    permissions,
    expiresAt,
    providerId: mode === 'dedicated' ? providerId : undefined,
    upstreamApiKey: mode === 'dedicated' ? upstreamApiKey : undefined,
  });

  return c.json({ data: { ...result.record, plainText: result.plainText } }, 201);
});

// GET /admin/api-keys/:id - get key details
adminApiKeys.get('/:id', async (c) => {
  const id = Number(c.req.param('id'));
  if (isNaN(id)) {
    return c.json({ error: 'Invalid key ID' }, 400);
  }

  const key = await getApiKeyById(id);
  if (!key) {
    return c.json({ error: 'API key not found' }, 404);
  }
  // 受限查看者（密钥登录=自己 / 分组管理员=辖组成员）才能看密钥配置（越权
  // id 按 404 处理，不透露存在性）。
  if (!(await scopedViewerOwnsKey(c.get('auth'), key.userId))) {
    return c.json({ error: 'API key not found' }, 404);
  }

  return c.json({ data: key });
});

// GET /admin/api-keys/:id/secret - reveal full API key
// 受限查看者可查看范围内密钥的明文：密钥登录（role='user'）= 自己（忘钥自助
// 取回）；分组管理员（role='group_admin'）= 辖组成员的密钥（成员自身可看，
// 管理员同等可见——明文属「成员原本可查看的密钥」范畴）。别人的按 404 处理。
// 写方法已被 adminAuthMiddleware 的 GET-only 白名单挡掉。
adminApiKeys.get('/:id/secret', async (c) => {
  const id = Number(c.req.param('id'));
  if (isNaN(id)) {
    return c.json({ error: 'Invalid key ID' }, 400);
  }

  const key = await getApiKeyById(id);
  if (!key) {
    return c.json({ error: 'API key not found' }, 404);
  }
  if (!(await scopedViewerOwnsKey(c.get('auth'), key.userId))) {
    return c.json({ error: 'API key not found' }, 404);
  }

  const secret = await getApiKeySecret(id);
  return c.json({ data: { id, keySecret: secret } });
});

// ── 上游借调（dedicated 专用）────────────────────────────────────────────────
// 原上游 key 额度耗尽时，管理员临时借用其他上游凭证：借用期间请求改走
// borrowedProviderId 的 baseUrl + 借来的凭证；expiresAt 到期由 auth 惰性恢复，
// 或管理员随时 DELETE 手动还原。原 upstream_api_key_enc 永不被覆盖。

// POST /admin/api-keys/:id/borrow - 设置/替换借调
// 两种来源：sourceKeyId（复制另一个一对一 key 的原始绑定凭证快照）或
// providerId + upstreamApiKey（手动指定）。expiresAt 可空 = 不限期。
adminApiKeys.post('/:id/borrow', async (c) => {
  const id = Number(c.req.param('id'));
  if (isNaN(id)) {
    return c.json({ error: 'Invalid key ID' }, 400);
  }

  const existing = await getApiKeyById(id);
  if (!existing) {
    return c.json({ error: 'API key not found' }, 404);
  }
  if (existing.mode !== 'dedicated') {
    return c.json({ error: '只有一对一转发密钥支持上游借调' }, 400);
  }

  let body: Record<string, unknown>;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const sourceKeyId = body.sourceKeyId as number | undefined;
  const providerId = body.providerId as number | undefined;
  // 凭证 trim,同创建/编辑(纯空白 trim 后为空串 → 走「借服务商默认密钥」分支)。
  const upstreamApiKey = (body.upstreamApiKey as string | undefined)?.trim();

  let effectiveProviderId: number;
  let effectiveKey: string;
  // 调用模式：从密钥借 = 原样透传（dedicated 一对一本义，含跨服务商——协议
  // 兼容由管理员确认）；手动指定 = 走普通密钥的 Provider 管线（模型路由 +
  // 双协议转换），解决跨服务商协议不匹配。
  let borrowMode: 'passthrough' | 'provider';
  if (sourceKeyId !== undefined) {
    borrowMode = 'passthrough';
    if (sourceKeyId === id) {
      return c.json({ error: '不能借用密钥自身的凭证，请选择其他一对一密钥' }, 400);
    }
    const src = await getDedicatedCredentialSnapshot(sourceKeyId);
    if (!src) {
      return c.json({ error: '来源密钥不存在，或不是一对一转发密钥' }, 404);
    }
    // 借出来源的**原始绑定**凭证（upstream_api_key_enc + providerId），刻意不看
    // 来源自身的借调状态：A 借 B、B 又借 A 时各自拿到对方原凭证（干净互换），
    // 不会借回自己的凭证（空转）；来源正借调中时也不会把第三方（未经其主人
    // 授权）的凭证转借出去。「借自谁」的展示与实际生效凭证始终一致。
    effectiveProviderId = src.providerId!;
    effectiveKey = src.upstreamApiKey!;
    if (!effectiveProviderId || !effectiveKey) {
      return c.json({ error: '来源密钥未配置上游凭证，无法借调' }, 400);
    }
    // 跨服务商防呆：dedicated 原样透传——客户端实际怎么调用（路径/协议/请求
    // 体）就原样转发到借来的上游，与原绑定服务商无关；客户端调用方式与借来
    // 上游不兼容（如 OpenAI 协议请求打到 Anthropic 端点）会直接 4xx。默认只
    // 允许借同服务商的密钥；跨服务商须显式 allowCrossProvider: true（前端有
    // 对应开关），或改用手动指定服务商方式（borrow_mode=provider，网关按客户
    // 端协议自动转换后再发上游）。错误消息面向管理员：说清两条出路，不夹带
    // API 字段名。
    if (effectiveProviderId !== existing.providerId && body.allowCrossProvider !== true) {
      return c.json(
        {
          error:
            '所选来源密钥属于另一家服务商。从密钥借调是原样透传，需自行确认调用兼容；' +
            '如确认，请勾选「允许选择不同服务商的密钥」后重试；如需网关自动转换协议，请改用「手动指定服务商」方式借调',
        },
        400,
      );
    }
  } else if (providerId !== undefined || upstreamApiKey !== undefined) {
    borrowMode = 'provider';
    if (!providerId) {
      return c.json({ error: '请选择要借调到的服务商（上游密钥可留空，留空则使用该服务商的默认密钥）' }, 400);
    }
    if (!(await providerExists(providerId))) {
      return c.json({ error: '服务商不存在' }, 404);
    }
    effectiveProviderId = providerId;
    if (upstreamApiKey) {
      effectiveKey = upstreamApiKey;
    } else {
      // 未显式给 key → 借该服务商的默认密钥（快照语义：借调期间 provider 默认
      // key 轮换不影响进行中的借用，与「从其他密钥借」一致）。
      const defaultKey = await getProviderDefaultKey(providerId);
      if (!defaultKey) {
        return c.json({ error: '该服务商未配置默认密钥，请填写上游 API 密钥后再借调' }, 400);
      }
      effectiveKey = defaultKey;
    }
  } else {
    return c.json({ error: '请选择来源密钥（从其他一对一密钥借）或手动指定服务商' }, 400);
  }

  // 开始时间：默认立即（null）；可预约未来时刻（「提前设置」）。
  const startAtRaw = body.startAt as string | null | undefined;
  let startAt = startAtRaw ? new Date(startAtRaw) : null;
  if (startAt && isNaN(startAt.getTime())) {
    return c.json({ error: '借调开始时间格式不合法' }, 400);
  }
  // 已过的开始时间归一化为「立即开始」而非报错：用户从填写到提交存在时间差
  // （选好「现在」再浏览/填写其他字段，几分钟后提交就成了过去时刻），拒绝
  // 对刚填完表单的用户不合理；过去的开始时刻语义上等价于立即开始
  // （isBorrowActive 对已过开始时间本就判 active）。60s 容差内视为「现在」
  // 原样保留（亚秒时钟偏差不影响展示口径）。
  if (startAt && startAt.getTime() < Date.now() - 60_000) startAt = null;

  const expiresAtRaw = body.expiresAt as string | null | undefined;
  const expiresAt = expiresAtRaw ? new Date(expiresAtRaw) : null;
  if (expiresAt && (isNaN(expiresAt.getTime()) || expiresAt.getTime() <= Date.now())) {
    return c.json({ error: '借调到期时间必须晚于当前时间' }, 400);
  }
  if (expiresAt && startAt && expiresAt.getTime() <= startAt.getTime()) {
    return c.json({ error: '借调到期时间必须晚于开始时间' }, 400);
  }

  const noteRaw = body.note as string | undefined;
  const note = typeof noteRaw === 'string' && noteRaw.trim() ? noteRaw.trim().slice(0, 200) : null;

  await setApiKeyBorrow(id, {
    borrowedUpstreamKey: effectiveKey,
    borrowedProviderId: effectiveProviderId,
    borrowStartAt: startAt,
    borrowExpiresAt: expiresAt,
    borrowNote: note,
    borrowMode,
    // 来源密钥（从密钥借时记录，供借调中回看「借自谁」；手动指定为 null）
    borrowedFromKeyId: sourceKeyId ?? null,
  });

  const updated = await getApiKeyById(id);
  return c.json({ data: updated });
});

// DELETE /admin/api-keys/:id/borrow - 手动还原（幂等，无借用时同样成功）
adminApiKeys.delete('/:id/borrow', async (c) => {
  const id = Number(c.req.param('id'));
  if (isNaN(id)) {
    return c.json({ error: 'Invalid key ID' }, 400);
  }

  const existing = await getApiKeyById(id);
  if (!existing) {
    return c.json({ error: 'API key not found' }, 404);
  }
  if (existing.mode !== 'dedicated') {
    return c.json({ error: '只有一对一转发密钥支持上游借调' }, 400);
  }

  await clearApiKeyBorrow(id);
  const updated = await getApiKeyById(id);
  return c.json({ data: updated });
});

// POST /admin/api-keys/:id/upstream-key — 密钥登录用户自助轮换自己一对一
// 密钥的上游凭证（2026-12）。与管理员 PATCH 的换绑分支同口径：
// - 归属校验 scopedViewerOwnsKey（user=key.userId 必须是自己，越权 404 不
//   透露存在性；admin token 恒过——管理员走此端点等价于轻量换绑，无副作用）
// - 仅 mode='dedicated'（一对一密钥才有「自己的上游凭证」；user/app/admin
//   模式的上游凭证在 providers 表，不在此端点范围）
// - 凭证 trim（2026-11 坑：不可见首尾空白会让上游拒鉴权），纯空白 400
// - **换绑即解除借调**（clearApiKeyBorrow）：生效中/已预约的借调快照指向旧
//   凭证，不清会让新凭证静默不生效（与管理员 PATCH/regenerate 同根因）
// - 不允许换 providerId（换服务商涉及协议兼容与借调归属判定，找管理员）
// - 新凭证明文不回显；pino warn 审计（自助敏感操作）
adminApiKeys.post('/:id/upstream-key', async (c) => {
  const id = Number(c.req.param('id'));
  if (!Number.isInteger(id) || id <= 0) {
    return c.json({ error: 'Invalid key ID' }, 400);
  }

  let body: Record<string, unknown>;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const upstreamApiKey = String(body.upstreamApiKey ?? '').trim();
  if (upstreamApiKey === '') {
    return c.json({ error: '上游 API 密钥不能为空或纯空白字符' }, 400);
  }

  const existing = await getApiKeyById(id);
  if (!existing) {
    return c.json({ error: 'API key not found' }, 404);
  }
  if (!(await scopedViewerOwnsKey(c.get('auth'), existing.userId))) {
    return c.json({ error: 'API key not found' }, 404);
  }
  if (existing.mode !== 'dedicated') {
    return c.json({ error: '只有一对一转发密钥可以配置上游密钥' }, 400);
  }

  // 换绑即解除借调（WHERE 带 IS NOT NULL：无借用行是 no-op，幂等）
  await clearApiKeyBorrow(id);
  await updateApiKey(id, { upstreamApiKey });
  getLogger().warn(
    { id, keyPrefix: existing.keyPrefix, keyName: existing.name },
    'api-keys: user rotated own upstream key',
  );
  return c.json({ data: { success: true, id } });
});

// PATCH /admin/api-keys/:id - update key
adminApiKeys.patch('/:id', async (c) => {
  const id = Number(c.req.param('id'));
  if (isNaN(id)) {
    return c.json({ error: 'Invalid key ID' }, 400);
  }

  const existing = await getApiKeyById(id);
  if (!existing) {
    return c.json({ error: 'API key not found' }, 404);
  }

  let body: Record<string, unknown>;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const name = body.name as string | undefined;
  const permissions = body.permissions as Record<string, unknown> | undefined;
  const expiresAt = body.expiresAt !== undefined
    ? (body.expiresAt ? new Date(body.expiresAt as string) : null)
    : undefined;
  const upstreamApiKey = (body.upstreamApiKey as string | undefined)?.trim();
  if (upstreamApiKey !== undefined && existing.mode !== 'dedicated') {
    return c.json({ error: '只有一对一转发密钥可以配置上游密钥' }, 400);
  }
  // 纯空白 trim 后为空串:显式 400 而非静默忽略,让管理员知道粘贴的内容有问题。
  if (upstreamApiKey === '') {
    return c.json({ error: '上游 API 密钥不能为纯空白字符' }, 400);
  }

  const permissionsError = checkPermissions(permissions);
  if (permissionsError) {
    return c.json({ error: permissionsError }, 400);
  }

  // Only dedicated keys bind to a provider; re-binding changes the upstream
  // baseUrl. Reject other modes and validate the target provider exists.
  const providerIdRaw = body.providerId;
  let providerId: number | undefined;
  if (providerIdRaw !== undefined) {
    if (existing.mode !== 'dedicated') {
      return c.json({ error: '只有一对一转发密钥可以绑定服务商' }, 400);
    }
    const pid = Number(providerIdRaw);
    if (!pid || isNaN(pid)) {
      return c.json({ error: 'providerId 无效' }, 400);
    }
    if (!(await providerExists(pid))) {
      return c.json({ error: '服务商不存在' }, 404);
    }
    providerId = pid;
  }

  // 换绑服务商 / 轮换上游密钥 = 开启新生命周期：顺带解除借调（与 regenerate
  // 同口径）。生效中或已预约的借调快照指向旧上游，保留会让新绑定静默不生效
  // ——authMiddleware 的 dedicated 分支按 borrowed_* 覆盖实际凭证，「不限期」
  // 借调（expiresAt=null）更是永不回退，表现即「换绑后怎么都不通 / 时好时坏」。
  // 只改 name/expiresAt 不清（改名字不影响借调）。clearApiKeyBorrow 的 WHERE
  // 带 IS NOT NULL：无借用的行是 no-op（幂等）。
  if (existing.mode === 'dedicated' && (providerId !== undefined || upstreamApiKey !== undefined)) {
    await clearApiKeyBorrow(id);
  }

  await updateApiKey(id, { name, permissions, expiresAt, upstreamApiKey, providerId });

  const updated = await getApiKeyById(id);
  return c.json({ data: updated });
});

// POST /admin/api-keys/:id/revoke - revoke key
adminApiKeys.post('/:id/revoke', async (c) => {
  const id = Number(c.req.param('id'));
  if (isNaN(id)) {
    return c.json({ error: 'Invalid key ID' }, 400);
  }

  const existing = await getApiKeyById(id);
  if (!existing) {
    return c.json({ error: 'API key not found' }, 404);
  }

  await revokeApiKey(id);
  const updated = await getApiKeyById(id);
  return c.json({ data: updated });
});

// POST /admin/api-keys/:id/regenerate - 重新生成密钥（防误改：仅已撤销的 key 可用）
// 旧密钥在撤销时已失效；这里换新 keySecret 并恢复 active，其余属性（模式/
// 绑定/权限/配额）原样保留。新明文仅本次响应返回一次（与创建一致）。
adminApiKeys.post('/:id/regenerate', async (c) => {
  const id = Number(c.req.param('id'));
  if (isNaN(id)) {
    return c.json({ error: 'Invalid key ID' }, 400);
  }

  const existing = await getApiKeyById(id);
  if (!existing) {
    return c.json({ error: 'API key not found' }, 404);
  }
  // 两步闸是防误改的核心：必须先显式撤销（明确表达「旧密钥作废」的意图）
  // 才能重新生成。对 active key 直接重新生成会让正在使用的客户端静默换钥。
  if (existing.status !== 'revoked') {
    return c.json({ error: '请先撤销密钥后再重新生成' }, 400);
  }

  const generated = generateApiKey(existing.mode);
  // 已过期的 expiresAt 保留会让新密钥生成即失效（validateApiKey 拒绝过期
  // key），清掉；未到期/永不过期的保留原值。
  const expired = !!existing.expiresAt && existing.expiresAt.getTime() <= Date.now();

  // 写时原子校验（repo WHERE status='revoked'）：读检查与写入之间的窗口内
  // 被并发 regenerate 抢先（状态已变回 active）时影响 0 行，拒绝并让管理员
  // 刷新重试——否则本次响应返回的明文一落地就被覆盖失效。
  const affected = await regenerateApiKey(id, generated, expired);
  if (affected === 0) {
    return c.json({ error: '密钥状态已变化（可能已被其他管理员重新生成），请刷新后重试' }, 409);
  }

  const updated = await getApiKeyById(id);
  return c.json({ data: { ...updated, plainText: generated.plainText } });
});

// DELETE /admin/api-keys/:id - delete key (only if revoked/expired)
adminApiKeys.delete('/:id', async (c) => {
  const id = Number(c.req.param('id'));
  if (isNaN(id)) {
    return c.json({ error: 'Invalid key ID' }, 400);
  }

  const existing = await getApiKeyById(id);
  if (!existing) {
    return c.json({ error: 'API key not found' }, 404);
  }

  if (existing.status === 'active') {
    return c.json({ error: '密钥正在使用中，请先撤销后再删除' }, 400);
  }

  await deleteApiKey(id);
  return c.json({ data: { message: 'API key deleted' } });
});
