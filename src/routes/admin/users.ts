import { Hono } from 'hono';
import {
  listUsers,
  getUserById,
  createUser,
  updateUser,
  deleteUser,
} from '../../db/repositories/users.js';
import { getUsageOverview } from '../../db/repositories/usage.js';

export const adminUsers = new Hono();

// GET /admin/users - list users
adminUsers.get('/', async (c) => {
  const page = Number(c.req.query('page') ?? 1);
  const pageSize = Number(c.req.query('pageSize') ?? 20);
  const search = c.req.query('search')?.trim() || undefined;
  const groupIdRaw = c.req.query('groupId');
  const groupId = groupIdRaw ? Number(groupIdRaw) : undefined;

  // 分组管理员强制注入 groupIds（概览页配额卡片的用户来源）：只列辖组成员，
  // 与 search/groupId AND 交集。密钥登录 user 进不了本端点（白名单 roles
  // 限定），管理员 token 不注入、行为不变。
  const auth = c.get('auth');
  const groupIds = auth?.adminRole === 'group_admin' ? (auth.adminGroupIds ?? []) : undefined;

  const result = await listUsers(
    { page, pageSize },
    search,
    groupId != null && !Number.isNaN(groupId) ? groupId : undefined,
    groupIds,
  );

  return c.json({
    data: result.items,
    pagination: { page, pageSize, total: result.total },
  });
});

// POST /admin/users - create user
adminUsers.post('/', async (c) => {
  let body: Record<string, unknown>;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  // trim 同 user-groups 的 name / 上游凭证口径：粘贴带入的不可见首尾空白会
  // 让「看似重名的两个标识」实为不同字符串、或反之悄悄撞唯一约束。
  const username = (body.username as string | undefined)?.trim();
  if (!username) {
    return c.json({ error: 'username is required' }, 400);
  }

  const identifier = (body.identifier as string | undefined)?.trim();
  if (!identifier) {
    return c.json({ error: 'identifier is required' }, 400);
  }

  // groupId is optional on create; non-number values default to ungrouped (null).
  const groupId = typeof body.groupId === 'number' ? body.groupId : null;

  // username 已允许重名；仍会撞 UNIQUE 的只有 identifier（唯一锚点）。
  try {
    const user = await createUser({ username, identifier, groupId });
    return c.json({ data: user }, 201);
  } catch (err) {
    if (err instanceof Error && /Duplicate entry/i.test(err.message)) {
      return c.json({ error: '用户标识已存在' }, 400);
    }
    throw err;
  }
});

// GET /admin/users/:id - get user details with usage summary
adminUsers.get('/:id', async (c) => {
  const id = Number(c.req.param('id'));
  if (isNaN(id)) {
    return c.json({ error: 'Invalid user ID' }, 400);
  }

  const user = await getUserById(id);
  if (!user) {
    return c.json({ error: 'User not found' }, 404);
  }

  const usage = await getUsageOverview({ userId: id });

  return c.json({ data: { ...user, usage } });
});

// PATCH /admin/users/:id - update user
adminUsers.patch('/:id', async (c) => {
  const id = Number(c.req.param('id'));
  if (isNaN(id)) {
    return c.json({ error: 'Invalid user ID' }, 400);
  }

  const existing = await getUserById(id);
  if (!existing) {
    return c.json({ error: 'User not found' }, 404);
  }

  let body: Record<string, unknown>;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const username = typeof body.username === 'string' ? body.username.trim() : undefined;
  const identifier = typeof body.identifier === 'string' ? body.identifier.trim() : undefined;
  if (username === '' || identifier === '') {
    return c.json({ error: 'username and identifier cannot be empty' }, 400);
  }
  const status = body.status as 'active' | 'disabled' | undefined;

  // groupId tri-state on PATCH: undefined = leave unchanged, null = ungroup,
  // number = assign to that group. Anything else (string, etc.) = unchanged.
  let groupId: number | null | undefined = undefined;
  if (body.groupId === null) groupId = null;
  else if (typeof body.groupId === 'number') groupId = body.groupId;

  try {
    await updateUser(id, { username, identifier, status, groupId });
  } catch (err) {
    // PATCH 改 identifier 撞已有用户时给出友好提示（默认会变 500）。
    if (err instanceof Error && /Duplicate entry/i.test(err.message)) {
      return c.json({ error: '用户标识已存在' }, 400);
    }
    throw err;
  }

  const updated = await getUserById(id);
  return c.json({ data: updated });
});

// DELETE /admin/users/:id - delete user (only if disabled)
adminUsers.delete('/:id', async (c) => {
  const id = Number(c.req.param('id'));
  if (isNaN(id)) {
    return c.json({ error: 'Invalid user ID' }, 400);
  }

  const existing = await getUserById(id);
  if (!existing) {
    return c.json({ error: 'User not found' }, 404);
  }

  if (existing.status === 'active') {
    return c.json({ error: '用户正在使用中，请先禁用后再删除' }, 400);
  }

  await deleteUser(id);
  return c.json({ data: { message: 'User deleted' } });
});
