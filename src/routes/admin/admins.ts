import { Hono } from 'hono';
import { superAdminGuard } from '../../middleware/admin-auth.js';
import {
  listAdmins,
  getAdminById,
  createAdmin,
  updateAdmin,
  resetAdminPassword,
  deleteAdmin,
  countSuperAdmins,
  missingGroupIds,
  type AdminRole,
} from '../../services/admin-auth.js';

export const adminAdmins = new Hono();

// Entire route is super_admin only. Runs after the global authMiddleware +
// adminAuthMiddleware (registered on /admin/* in app.ts), so auth.adminRole is
// already populated from the JWT payload.
adminAdmins.use('*', superAdminGuard);

const ROLES: readonly AdminRole[] = ['admin', 'super_admin', 'group_admin'];

/** 解析 body.groupIds：非数组/含非正整数 → null（调用方 400）。 */
function parseGroupIds(raw: unknown): number[] | null | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) return null;
  const ids: number[] = [];
  for (const v of raw) {
    const n = typeof v === 'number' ? v : Number(v);
    if (!Number.isInteger(n) || n <= 0) return null;
    ids.push(n);
  }
  return ids;
}

// GET /admin/admins - list admins
adminAdmins.get('/', async (c) => {
  const page = Number(c.req.query('page') ?? 1);
  const pageSize = Number(c.req.query('pageSize') ?? 20);
  const search = c.req.query('search')?.trim() || undefined;

  const result = await listAdmins({ page, pageSize }, search);

  return c.json({
    data: result.items,
    pagination: { page, pageSize, total: result.total },
  });
});

// POST /admin/admins - create admin
adminAdmins.post('/', async (c) => {
  let body: Record<string, unknown>;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const username = body.username as string | undefined;
  if (!username) {
    return c.json({ error: '用户名不能为空' }, 400);
  }
  const password = body.password as string | undefined;
  const role = (body.role as AdminRole | undefined) ?? 'admin';
  if (!ROLES.includes(role)) {
    return c.json({ error: 'role 必须是 admin、super_admin 或 group_admin' }, 400);
  }
  // 分组管理员必须携带非空分组（无分组=登录后看不到任何数据，必是配置疏漏）；
  // 其它角色携带 groupIds 一律 400（防误配出「带分组的普通管理员」脏语义）。
  const groupIds = parseGroupIds(body.groupIds);
  if (groupIds === null) {
    return c.json({ error: 'groupIds 必须是正整数数组' }, 400);
  }
  if (role === 'group_admin' && (!groupIds || groupIds.length === 0)) {
    return c.json({ error: '分组管理员必须分配至少一个用户分组' }, 400);
  }
  if (role !== 'group_admin' && groupIds !== undefined) {
    return c.json({ error: '仅分组管理员可分配分组' }, 400);
  }
  // 分组存在性前置校验：不存在时 400——若等到 createAdmin 内部落库后才抛,
  // 会留下「零分组孤儿账号」,且重试撞 username 唯一键陷入死胡同。
  if (role === 'group_admin' && groupIds) {
    const missing = await missingGroupIds(groupIds);
    if (missing.length > 0) {
      return c.json({ error: `分组不存在：${missing.map((id) => `#${id}`).join('、')}` }, 400);
    }
  }

  try {
    const { record, plainPassword } = await createAdmin({
      username,
      password: password || undefined,
      role,
      ...(role === 'group_admin' && groupIds ? { groupIds } : {}),
    });
    const detail = await getAdminById(record.id);
    return c.json({ data: { ...detail, plainPassword } }, 201);
  } catch (err) {
    const msg = err instanceof Error ? err.message : '创建失败';
    return c.json({ error: msg }, 400);
  }
});

// GET /admin/admins/:id - get admin details
adminAdmins.get('/:id', async (c) => {
  const id = Number(c.req.param('id'));
  if (isNaN(id)) {
    return c.json({ error: 'Invalid admin ID' }, 400);
  }

  const admin = await getAdminById(id);
  if (!admin) {
    return c.json({ error: 'Admin not found' }, 404);
  }

  return c.json({ data: admin });
});

// PATCH /admin/admins/:id - update role/status
adminAdmins.patch('/:id', async (c) => {
  const id = Number(c.req.param('id'));
  if (isNaN(id)) {
    return c.json({ error: 'Invalid admin ID' }, 400);
  }

  const auth = c.get('auth');
  // Self-protection: cannot change your own role/status.
  if (auth.adminUserId === id) {
    return c.json({ error: '不能修改当前登录的管理员账号' }, 400);
  }

  const existing = await getAdminById(id);
  if (!existing) {
    return c.json({ error: 'Admin not found' }, 404);
  }

  let body: Record<string, unknown>;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const role = body.role as AdminRole | undefined;
  const status = body.status as 'active' | 'disabled' | undefined;
  if (role !== undefined && !ROLES.includes(role)) {
    return c.json({ error: 'role 必须是 admin、super_admin 或 group_admin' }, 400);
  }

  // 分组分配语义：group_admin 显式带 groupIds = 全量替换（不带 = 保持现状，
  // 支持只改 status 的部分更新）；转为非 group_admin（无论是否带 groupIds）
  // 一律清空分配；非 group_admin 携带 groupIds → 400（防脏语义，同 POST）。
  const groupIds = parseGroupIds(body.groupIds);
  if (groupIds === null) {
    return c.json({ error: 'groupIds 必须是正整数数组' }, 400);
  }
  const finalRole = role ?? existing.role;
  if (finalRole === 'group_admin' && groupIds !== undefined && groupIds.length === 0) {
    return c.json({ error: '分组管理员必须分配至少一个用户分组' }, 400);
  }
  // 把非分组管理员转成 group_admin 必须同时给分组：不带 groupIds 会造出
  // 「零分组管理员」（登录后什么也看不到，必是配置疏漏）。
  if (finalRole === 'group_admin' && existing.role !== 'group_admin' && groupIds === undefined) {
    return c.json({ error: '转为分组管理员时必须分配至少一个用户分组' }, 400);
  }
  if (finalRole !== 'group_admin' && groupIds !== undefined) {
    return c.json({ error: '仅分组管理员可分配分组' }, 400);
  }
  // 分组存在性前置校验（同 POST;PATCH 无孤儿账号问题,但提前给出清晰 400）。
  if (finalRole === 'group_admin' && groupIds !== undefined) {
    const missing = await missingGroupIds(groupIds);
    if (missing.length > 0) {
      return c.json({ error: `分组不存在：${missing.map((id) => `#${id}`).join('、')}` }, 400);
    }
  }

  // Demoting a super_admin: refuse if it would leave zero super_admins.
  if (role && role !== 'super_admin' && existing.role === 'super_admin') {
    if ((await countSuperAdmins()) <= 1) {
      return c.json({ error: '至少需要保留一个超级管理员' }, 400);
    }
  }

  try {
    await updateAdmin(id, {
      role,
      status,
      ...(finalRole === 'group_admin' && groupIds !== undefined ? { groupIds } : {}),
    });
  } catch (err) {
    // 分组不存在（replaceAdminGroupAssignments 校验）等业务错误 → 400。
    const msg = err instanceof Error ? err.message : '更新失败';
    return c.json({ error: msg }, 400);
  }

  const updated = await getAdminById(id);
  return c.json({ data: updated });
});

// POST /admin/admins/:id/reset-password - generate a new random password
adminAdmins.post('/:id/reset-password', async (c) => {
  const id = Number(c.req.param('id'));
  if (isNaN(id)) {
    return c.json({ error: 'Invalid admin ID' }, 400);
  }

  const auth = c.get('auth');
  if (auth.adminUserId === id) {
    return c.json({ error: '不能重置当前登录账号的密码，请使用修改密码功能' }, 400);
  }

  const existing = await getAdminById(id);
  if (!existing) {
    return c.json({ error: 'Admin not found' }, 404);
  }

  const plainPassword = await resetAdminPassword(id);
  return c.json({ data: { plainPassword } });
});

// DELETE /admin/admins/:id - delete admin (only if disabled)
adminAdmins.delete('/:id', async (c) => {
  const id = Number(c.req.param('id'));
  if (isNaN(id)) {
    return c.json({ error: 'Invalid admin ID' }, 400);
  }

  const auth = c.get('auth');
  if (auth.adminUserId === id) {
    return c.json({ error: '不能删除当前登录的管理员账号' }, 400);
  }

  const existing = await getAdminById(id);
  if (!existing) {
    return c.json({ error: 'Admin not found' }, 404);
  }

  if (existing.status === 'active') {
    return c.json({ error: '请先禁用该管理员后再删除' }, 400);
  }

  // Deleting the last super_admin would lock everyone out of admin management.
  if (existing.role === 'super_admin' && (await countSuperAdmins()) <= 1) {
    return c.json({ error: '至少需要保留一个超级管理员' }, 400);
  }

  await deleteAdmin(id);
  return c.json({ data: { message: 'Admin deleted' } });
});
