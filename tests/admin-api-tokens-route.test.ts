import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

// 对接密钥管理路由测试：mock 仓储三函数 + logger（getLogger 未初始化即抛，
// 见 CLAUDE.md「懒初始化 logger 坑」），钉死校验矩阵、{data} 信封、明文仅
// 创建响应返回一次（列表无明文）与撤销幂等语义。

const mockList = vi.hoisted(() => vi.fn());
const mockCreate = vi.hoisted(() => vi.fn());
const mockRevoke = vi.hoisted(() => vi.fn());

vi.mock('../src/db/repositories/admin-api-tokens.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/db/repositories/admin-api-tokens.js')>();
  return { ...actual, listAdminApiTokens: mockList, createAdminApiToken: mockCreate, revokeAdminApiToken: mockRevoke };
});

const mockLogger = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('../src/utils/logger.js', () => ({
  createLogger: () => mockLogger,
  getLogger: () => mockLogger,
}));

import { adminApiTokens } from '../src/routes/admin/api-tokens.js';
import type { AuthContext } from '../src/middleware/auth.js';

// 真实部署中 authMiddleware 先于路由填充 c.get('auth').adminRole；此处用
// 注入中间件模拟（role 可指定，默认 super_admin——superAdminGuard 放行；
// 其余 AuthContext 字段对 guard 不可见，省略）。
type AdminRole = NonNullable<AuthContext['adminRole']>;

function makeApp(role: AdminRole = 'super_admin') {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth', { adminRole: role } as AuthContext);
    return next();
  });
  app.route('/admin/api-tokens', adminApiTokens);
  return app;
}

const sampleMeta = {
  id: 3,
  name: '运维平台',
  tokenPrefix: 'sys_sk_abc1',
  accessLevel: 'readonly' as const,
  scopes: ['users', 'usage'],
  status: 'active' as const,
  lastUsedAt: null,
  expiresAt: null,
  createdAt: '2026-12-18T00:00:00.000Z',
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('GET /admin/api-tokens', () => {
  it('返回 {data} 脱敏列表（无明文字段）', async () => {
    mockList.mockResolvedValue([sampleMeta]);
    const res = await makeApp().request('/admin/api-tokens');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).not.toHaveProperty('token');
    expect(body.data[0]).not.toHaveProperty('tokenSecret');
  });
});

describe('POST /admin/api-tokens', () => {
  function post(payload: unknown) {
    return makeApp().request('/admin/api-tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }

  it('合法参数 → 201，明文随响应返回一次（sys_sk_ 前缀），仓储收到清洗后参数', async () => {
    mockCreate.mockResolvedValue({ token: 'sys_sk_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', meta: sampleMeta });
    const res = await post({ name: ' 运维平台 ', accessLevel: 'readonly', scopes: ['users', 'usage', 'users'] });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.data.token).toMatch(/^sys_sk_/);
    // trim + 去重后透传
    expect(mockCreate).toHaveBeenCalledWith({
      name: '运维平台',
      accessLevel: 'readonly',
      scopes: ['users', 'usage'],
      expiresAt: null,
    });
  });

  it('带未来 expiresAt（ISO）→ 透传 Date', async () => {
    mockCreate.mockResolvedValue({ token: 'sys_sk_x', meta: sampleMeta });
    const future = new Date(Date.now() + 86_400_000).toISOString();
    const res = await post({ name: 'x', accessLevel: 'readwrite', scopes: ['logs'], expiresAt: future });
    expect(res.status).toBe(201);
    const arg = mockCreate.mock.calls[0][0] as { expiresAt: Date };
    expect(arg.expiresAt).toBeInstanceOf(Date);
  });

  it('校验矩阵：name 空 / accessLevel 非法 / scopes 空或非数组 / scope 非法值 / expiresAt 过去 → 400', async () => {
    expect((await post({ name: '  ', accessLevel: 'readonly', scopes: ['users'] })).status).toBe(400);
    expect((await post({ name: 'x', accessLevel: 'admin', scopes: ['users'] })).status).toBe(400);
    expect((await post({ name: 'x', accessLevel: 'readonly', scopes: [] })).status).toBe(400);
    expect((await post({ name: 'x', accessLevel: 'readonly', scopes: 'users' })).status).toBe(400);
    expect((await post({ name: 'x', accessLevel: 'readonly', scopes: ['admins'] })).status).toBe(400);
    expect(
      (await post({ name: 'x', accessLevel: 'readonly', scopes: ['users'], expiresAt: '2020-01-01T00:00:00Z' })).status,
    ).toBe(400);
    expect((await post({ name: 'x', accessLevel: 'readonly', scopes: ['users'], expiresAt: 'not-a-date' })).status).toBe(400);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('scopes 含 admins（刻意排除的资源）→ 400 且消息列出可选清单', async () => {
    const res = await post({ name: 'x', accessLevel: 'readwrite', scopes: ['users', 'admins'] });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain('admins');
    expect(body.error).toContain('users');
  });
});

describe('superAdminGuard（管理权限仅超管）', () => {
  it('admin / group_admin / user 角色 → 403，仓储不被触碰', async () => {
    const roles: AdminRole[] = ['admin', 'group_admin', 'user'];
    for (const role of roles) {
      const res = await makeApp(role).request('/admin/api-tokens');
      if (res.status !== 403) throw new Error(`role=${role} 应 403，实际 ${res.status}`);
      const body = await res.json();
      expect(body.error).toContain('超级管理员');
    }
    expect(mockList).not.toHaveBeenCalled();
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('无 auth 上下文（未认证直达）→ 403', async () => {
    const app = new Hono();
    app.route('/admin/api-tokens', adminApiTokens);
    const res = await app.request('/admin/api-tokens');
    expect(res.status).toBe(403);
  });
});

describe('DELETE /admin/api-tokens/:id', () => {
  it('撤销成功 → 200 {data:{success:true}}', async () => {
    mockRevoke.mockResolvedValue('revoked');
    const res = await makeApp().request('/admin/api-tokens/3', { method: 'DELETE' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.success).toBe(true);
    expect(mockRevoke).toHaveBeenCalledWith(3);
  });

  it('不存在 → 404；已撤销（幂等）→ 200', async () => {
    mockRevoke.mockResolvedValueOnce(null);
    expect((await makeApp().request('/admin/api-tokens/99', { method: 'DELETE' })).status).toBe(404);
    mockRevoke.mockResolvedValueOnce('already');
    expect((await makeApp().request('/admin/api-tokens/3', { method: 'DELETE' })).status).toBe(200);
  });

  it('非法 id → 400', async () => {
    const res = await makeApp().request('/admin/api-tokens/abc', { method: 'DELETE' });
    expect(res.status).toBe(400);
  });
});
