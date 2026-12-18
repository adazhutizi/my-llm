import { Hono } from 'hono';
import {
  ADMIN_API_TOKEN_SCOPES,
  listAdminApiTokens,
  createAdminApiToken,
  revokeAdminApiToken,
  type AdminApiTokenAccessLevel,
} from '../../db/repositories/admin-api-tokens.js';
import { superAdminGuard } from '../../middleware/admin-auth.js';
import { getLogger } from '../../utils/logger.js';

// 对接密钥管理——三道防线：
// ① 仅 super_admin JWT（superAdminGuard，与 /admin/admins 同款；普通 admin
//   不可管理对接密钥——静态长期凭证的签发面收窄到超管）；② viewer 白名单
//   不含本路由（user/group_admin 403）；③ api-tokens 不在 ADMIN_API_TOKEN_
//   SCOPES 清单（sys_sk_ 静态密钥 403，杜绝自我复制提权）。

export const adminApiTokens = new Hono();

adminApiTokens.use('*', superAdminGuard);

// GET /admin/api-tokens — 列表（脱敏：tokenSecret 不出库；明文仅创建时返回一次）
adminApiTokens.get('/', async (c) => {
  const rows = await listAdminApiTokens();
  return c.json({ data: rows });
});

// POST /admin/api-tokens — 创建。body: { name, accessLevel, scopes, expiresAt? }
adminApiTokens.post('/', async (c) => {
  let body: {
    name?: unknown;
    accessLevel?: unknown;
    scopes?: unknown;
    expiresAt?: unknown;
  };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const name = String(body.name ?? '').trim();
  if (name.length === 0 || name.length > 100) {
    return c.json({ error: 'name 必填（1~100 字符）' }, 400);
  }

  const accessLevel = body.accessLevel as AdminApiTokenAccessLevel;
  if (accessLevel !== 'readonly' && accessLevel !== 'readwrite') {
    return c.json({ error: 'accessLevel 必须为 readonly 或 readwrite' }, 400);
  }

  const rawScopes = body.scopes;
  if (!Array.isArray(rawScopes) || rawScopes.length === 0) {
    return c.json({ error: 'scopes 必须为非空数组（至少授权一个资源）' }, 400);
  }
  const scopes = [...new Set(rawScopes.map((v) => String(v).trim()))].filter((v) => v.length > 0);
  if (scopes.length === 0) {
    return c.json({ error: 'scopes 不能全为空白' }, 400);
  }
  const invalid = scopes.filter((s) => !(ADMIN_API_TOKEN_SCOPES as readonly string[]).includes(s));
  if (invalid.length > 0) {
    return c.json({ error: `不可授权的资源：${invalid.join('、')}（可选：${ADMIN_API_TOKEN_SCOPES.join('、')}）` }, 400);
  }

  // 可选过期时间：ISO 字符串，须晚于当前时刻
  let expiresAt: Date | null = null;
  if (body.expiresAt != null && body.expiresAt !== '') {
    const d = new Date(String(body.expiresAt));
    if (isNaN(d.getTime())) {
      return c.json({ error: 'expiresAt 不是合法的时间' }, 400);
    }
    if (d.getTime() <= Date.now()) {
      return c.json({ error: 'expiresAt 必须晚于当前时间' }, 400);
    }
    expiresAt = d;
  }

  try {
    const result = await createAdminApiToken({ name, accessLevel, scopes, expiresAt });
    getLogger().warn(
      { id: result.meta.id, name, accessLevel, scopes },
      'api-tokens: admin api token created',
    );
    // 明文仅本次返回一次（与 api_keys 创建同口径）
    return c.json({ data: { ...result.meta, token: result.token } }, 201);
  } catch (err) {
    getLogger().error({ err, name }, 'api-tokens: create failed');
    return c.json({ error: '创建失败，请稍后重试' }, 500);
  }
});

// DELETE /admin/api-tokens/:id — 撤销（幂等：已撤销也返回成功）
adminApiTokens.delete('/:id', async (c) => {
  const id = Number(c.req.param('id'));
  if (!Number.isInteger(id) || id <= 0) {
    return c.json({ error: 'Invalid id' }, 400);
  }
  try {
    const outcome = await revokeAdminApiToken(id);
    if (outcome === null) {
      return c.json({ error: 'Not found' }, 404);
    }
    if (outcome === 'revoked') {
      getLogger().warn({ id }, 'api-tokens: admin api token revoked');
    }
    return c.json({ data: { success: true, id } });
  } catch (err) {
    getLogger().error({ err, id }, 'api-tokens: revoke failed');
    return c.json({ error: '撤销失败，请稍后重试' }, 500);
  }
});
