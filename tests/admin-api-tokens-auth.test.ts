import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

// 对接静态密钥（sys_sk_）认证链测试：authMiddleware 的 sys_sk_ 分支 +
// adminAuthMiddleware 的两层权限收口（readonly 拒写 × scope 资源白名单）。
// 仓储层 mock（validateAdminApiToken），探测路由仅回 ok。

const mockValidate = vi.hoisted(() => vi.fn());

vi.mock('../src/db/repositories/admin-api-tokens.js', () => ({
  validateAdminApiToken: mockValidate,
  ADMIN_API_TOKEN_SCOPES: [
    'users', 'user-groups', 'apps', 'api-keys', 'providers', 'models',
    'usage', 'reports', 'logs', 'quotas', 'rate-limits', 'ua-policies',
  ],
}));

import { authMiddleware } from '../src/middleware/auth.js';
import { adminAuthMiddleware } from '../src/middleware/admin-auth.js';

function makeApp() {
  const app = new Hono();
  // 照真实部署：authMiddleware 同时挂管理与 LLM 链
  app.use('/admin/*', authMiddleware);
  app.use('/admin/*', adminAuthMiddleware);
  app.use('/openai/*', authMiddleware);
  app.get('/admin/users', (c) => c.json({ ok: true }));
  app.post('/admin/users', (c) => c.json({ ok: true }));
  app.get('/admin/api-tokens', (c) => c.json({ ok: true }));
  app.get('/openai/v1/models', (c) => c.json({ ok: true }));
  // POST 查询豁免测试的探测端点（QUERY_POST_ENDPOINTS 清单内/外）
  app.post('/admin/usage/overview', (c) => c.json({ ok: true }));
  app.post('/admin/logs', (c) => c.json({ ok: true }));
  app.post('/admin/logs/archive', (c) => c.json({ ok: true }));
  app.post('/admin/api-keys', (c) => c.json({ ok: true }));
  return app;
}

function tokenRecord(overrides: Partial<{ accessLevel: 'readonly' | 'readwrite'; scopes: string[] }> = {}) {
  return {
    id: 7,
    name: '运维平台',
    accessLevel: 'readwrite',
    scopes: ['users', 'usage'],
    ...overrides,
  };
}

function req(app: ReturnType<typeof makeApp>, path: string, method = 'GET') {
  return app.request(path, { method, headers: { Authorization: 'Bearer sys_sk_abc123' } });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('静态对接密钥认证（authMiddleware sys_sk_ 分支）', () => {
  it('有效密钥 + scope 内 GET → 放行', async () => {
    mockValidate.mockResolvedValue(tokenRecord({ accessLevel: 'readonly', scopes: ['users'] }));
    const res = await req(makeApp(), '/admin/users');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it('密钥无效/已撤销/已过期（validate 返 null）→ 401', async () => {
    mockValidate.mockResolvedValue(null);
    const res = await req(makeApp(), '/admin/users');
    expect(res.status).toBe(401);
  });

  it('sys_sk_ 打 LLM 链（/openai/*）→ 401（仅管理路由有效）', async () => {
    mockValidate.mockResolvedValue(tokenRecord());
    const res = await req(makeApp(), '/openai/v1/models');
    expect(res.status).toBe(401);
    expect(mockValidate).not.toHaveBeenCalled();
  });
});

describe('静态对接密钥权限收口（adminAuthMiddleware）', () => {
  it('readonly + 写方法 → 403', async () => {
    mockValidate.mockResolvedValue(tokenRecord({ accessLevel: 'readonly', scopes: ['users'] }));
    const res = await req(makeApp(), '/admin/users', 'POST');
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toContain('只读');
  });

  it('readwrite + 写方法 + scope 内 → 放行', async () => {
    mockValidate.mockResolvedValue(tokenRecord({ scopes: ['users'] }));
    const res = await req(makeApp(), '/admin/users', 'POST');
    expect(res.status).toBe(200);
  });

  it('scope 外资源 → 403（错误消息带资源名）', async () => {
    mockValidate.mockResolvedValue(tokenRecord({ accessLevel: 'readwrite', scopes: ['usage'] }));
    const res = await req(makeApp(), '/admin/users');
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toContain('users');
  });

  it('api-tokens 自身不在任何 scope 清单内 → 静态密钥无法管理对接密钥（防自我复制）', async () => {
    // 给满全部官方 scope 也进不去——api-tokens 刻意不在清单里
    mockValidate.mockResolvedValue(
      tokenRecord({
        accessLevel: 'readwrite',
        scopes: ['users', 'user-groups', 'apps', 'api-keys', 'providers', 'models', 'usage', 'reports', 'logs', 'quotas', 'rate-limits', 'ua-policies'],
      }),
    );
    const res = await req(makeApp(), '/admin/api-tokens');
    expect(res.status).toBe(403);
  });
});

describe('readonly 密钥对 POST 查询端点的豁免（WAF 友好查询）', () => {
  function post(path: string) {
    return makeApp().request(path, { method: 'POST', headers: { Authorization: 'Bearer sys_sk_abc123' } });
  }

  it('readonly + POST /admin/usage/overview（查询端点清单内）→ 放行', async () => {
    mockValidate.mockResolvedValue(tokenRecord({ accessLevel: 'readonly', scopes: ['usage'] }));
    const res = await post('/admin/usage/overview');
    expect(res.status).toBe(200);
  });

  it('readonly + POST 写语义端点（清单外）→ 仍 403', async () => {
    mockValidate.mockResolvedValue(tokenRecord({ accessLevel: 'readonly', scopes: ['api-keys'] }));
    const res = await post('/admin/api-keys');
    expect(res.status).toBe(403);
  });

  it('readonly + POST /admin/logs（列表查询）→ 放行', async () => {
    mockValidate.mockResolvedValue(tokenRecord({ accessLevel: 'readonly', scopes: ['logs'] }));
    const res = await post('/admin/logs');
    expect(res.status).toBe(200);
  });

  it('清单端点带子路径不误放行（精确匹配）', async () => {
    mockValidate.mockResolvedValue(tokenRecord({ accessLevel: 'readonly', scopes: ['logs'] }));
    const res = await post('/admin/logs/archive');
    expect(res.status).toBe(403);
  });
});
