import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

vi.mock('../src/db/repositories/users.js', () => ({
  listUsers: vi.fn(),
  getUserById: vi.fn(),
  createUser: vi.fn(),
  updateUser: vi.fn(),
  deleteUser: vi.fn(),
}));

vi.mock('../src/db/repositories/usage.js', () => ({
  getUsageOverview: vi.fn(),
}));

import { adminUsers } from '../src/routes/admin/users.js';
import { getUserById, createUser, updateUser } from '../src/db/repositories/users.js';

const mockedGetUserById = vi.mocked(getUserById);
const mockedCreateUser = vi.mocked(createUser);
const mockedUpdateUser = vi.mocked(updateUser);

const userRow = {
  id: 1,
  username: 'Alice',
  identifier: 'user-1',
  status: 'active',
  groupId: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

function makeApp(): Hono {
  const app = new Hono();
  app.route('/', adminUsers);
  return app;
}

function duplicateEntryError(): Error {
  // mysql2 的唯一约束冲突消息形如：
  // Duplicate entry 'user-1' for key 'users_identifier_unique'
  return new Error("Duplicate entry 'user-1' for key 'users_identifier_unique'");
}

describe('POST /admin/users（username 允许重名）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('同名不同标识的创建成功（重名合法，路由不做唯一性拦截）', async () => {
    const app = makeApp();
    const created = { ...userRow, id: 2, identifier: 'user-2' };
    mockedCreateUser.mockResolvedValue(created as never);

    const res = await app.request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'Alice', identifier: 'user-2' }),
    });

    expect(res.status).toBe(201);
    // 重名是刻意的：username 原样透传，不与 identifier 混淆。
    expect(mockedCreateUser).toHaveBeenCalledWith({
      username: 'Alice',
      identifier: 'user-2',
      groupId: null,
    });
    const body = await res.json();
    expect(body).toEqual({ data: created });
  });

  it('identifier 撞唯一约束返回 400 用户标识已存在', async () => {
    const app = makeApp();
    mockedCreateUser.mockRejectedValue(duplicateEntryError() as never);

    const res = await app.request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'Alice', identifier: 'user-1' }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('用户标识已存在');
  });

  it('username 与 identifier 先 trim 再入库', async () => {
    const app = makeApp();
    mockedCreateUser.mockResolvedValue(userRow as never);

    const res = await app.request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: '  Alice  ', identifier: ' user-1 ' }),
    });

    expect(res.status).toBe(201);
    expect(mockedCreateUser).toHaveBeenCalledWith({
      username: 'Alice',
      identifier: 'user-1',
      groupId: null,
    });
  });

  it('缺 username 或 identifier 返回 400', async () => {
    const app = makeApp();

    const noUsername = await app.request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 'user-1' }),
    });
    expect(noUsername.status).toBe(400);

    const noIdentifier = await app.request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'Alice' }),
    });
    expect(noIdentifier.status).toBe(400);

    expect(mockedCreateUser).not.toHaveBeenCalled();
  });
});

describe('PATCH /admin/users/:id', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('identifier 改名撞唯一约束返回 400（不再变成 500）', async () => {
    const app = makeApp();
    mockedGetUserById.mockResolvedValue(userRow as never);
    mockedUpdateUser.mockRejectedValue(duplicateEntryError() as never);

    const res = await app.request('/1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 'user-1' }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('用户标识已存在');
  });

  it('重命名 username 成功（重名合法）', async () => {
    const app = makeApp();
    const renamed = { ...userRow, username: 'Bob' };
    mockedGetUserById
      .mockResolvedValueOnce(userRow as never)
      .mockResolvedValueOnce(renamed as never);
    mockedUpdateUser.mockResolvedValue(undefined as never);

    const res = await app.request('/1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'Bob' }),
    });

    expect(res.status).toBe(200);
    expect(mockedUpdateUser).toHaveBeenCalledWith(1, {
      username: 'Bob',
      identifier: undefined,
      status: undefined,
      groupId: undefined,
    });
    const body = await res.json();
    expect(body).toEqual({ data: renamed });
  });

  it('trim 后的空 username / identifier 返回 400', async () => {
    const app = makeApp();
    mockedGetUserById.mockResolvedValue(userRow as never);

    const res = await app.request('/1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: '   ' }),
    });

    expect(res.status).toBe(400);
    expect(mockedUpdateUser).not.toHaveBeenCalled();
  });
});
