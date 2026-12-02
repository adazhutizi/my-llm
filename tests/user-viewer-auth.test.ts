import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

// ── 模块 mock ─────────────────────────────────────────────────────────────
// 密钥登录验证 = users 表点查 + validateApiKey（明文匹配），全部 mock 掉。
// detectKeyMode 供登录路由做智能识别（密码是否带密钥前缀），内联真实逻辑。
vi.mock('../src/services/api-key.js', () => ({
  validateApiKey: vi.fn(),
  detectKeyMode: (key: string) =>
    typeof key === 'string'
      ? ['usr_sk_', 'app_sk_', 'adm_sk_', 'ded_sk_'].find((p) => key.startsWith(p)) != null
        ? ('user' as const)
        : null
      : null,
}));

// getDb 返回的查询链按 userRows 出行（verifyUserKeyLogin 的 users 点查）。
let userRows: Record<string, unknown>[] = [];
vi.mock('../src/db/index.js', () => ({
  getDb: vi.fn(() => ({
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => userRows,
        }),
      }),
    }),
  })),
}));

// JWT 签发需要 jwt.secret/expiresIn；测试环境未 loadConfig。
vi.mock('../src/config/index.js', () => ({
  getConfig: () => ({
    jwt: { secret: 'test-secret', expiresIn: 86400, renewThreshold: 28800 },
  }),
}));

// logs 仓储（路由 + admin-auth.ts 的 formatUtcDateTime 共用此模块）。
vi.mock('../src/db/repositories/logs.js', () => ({
  formatUtcDateTime: (d: Date) => d.toISOString().slice(0, 19).replace('T', ' '),
  listRequestLogs: vi.fn(),
  getRequestDetail: vi.fn(),
  getRequestLogOwnerId: vi.fn(),
  getLogFilterOptions: vi.fn(),
  runLogArchive: vi.fn(),
}));

// 日志 AI 小结（详情路由附带读取缓存；登录测试用不到）。
vi.mock('../src/services/log-summary.js', () => ({
  generateLogSummary: vi.fn(),
  getCachedSummary: vi.fn(async () => null),
}));

// 报表仓储（断言收到的 filters 即可，聚合逻辑另有 reports.test.ts）。
vi.mock('../src/db/repositories/reports.js', () => ({
  getReportOverview: vi.fn(async () => ({})),
  getReportTrends: vi.fn(async () => []),
  getReportByModel: vi.fn(async () => []),
  getReportByProvider: vi.fn(async () => []),
  getReportByStatus: vi.fn(async () => []),
}));

import { adminAuth } from '../src/routes/admin/auth.js';
import { adminLogs } from '../src/routes/admin/logs.js';
import { adminReports } from '../src/routes/admin/reports.js';
import { adminAuthMiddleware } from '../src/middleware/admin-auth.js';
import { authMiddleware } from '../src/middleware/auth.js';
import type { AuthContext } from '../src/middleware/auth.js';
import { validateApiKey } from '../src/services/api-key.js';
import {
  listRequestLogs,
  getRequestDetail,
  getRequestLogOwnerId,
  getLogFilterOptions,
} from '../src/db/repositories/logs.js';
import { getReportOverview, getReportTrends } from '../src/db/repositories/reports.js';
import { getCachedSummary } from '../src/services/log-summary.js';

const mockedValidateApiKey = vi.mocked(validateApiKey);
const mockedListRequestLogs = vi.mocked(listRequestLogs);
const mockedGetRequestDetail = vi.mocked(getRequestDetail);
const mockedGetOwner = vi.mocked(getRequestLogOwnerId);
const mockedGetFilterOptions = vi.mocked(getLogFilterOptions);
const mockedGetReportOverview = vi.mocked(getReportOverview);
const mockedGetReportTrends = vi.mocked(getReportTrends);
const mockedGetCachedSummary = vi.mocked(getCachedSummary);

// ── 测试数据 ───────────────────────────────────────────────────────────────

const gatewayUser = {
  id: 1,
  username: '张三',
  identifier: 'zhang-san',
  status: 'active',
  groupId: null,
  createdAt: new Date(),
  updatedAt: new Date(),
};

/** 与该用户关联的 usr_sk_ key（validateApiKey 的返回形状，只取被读的字段）。 */
const ownedKey = { id: 11, userId: 1, status: 'active' as const };

function makeKey(partial: Partial<Record<string, unknown>> = {}) {
  return { ...ownedKey, ...partial } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  userRows = [{ ...gatewayUser }];
  mockedValidateApiKey.mockResolvedValue(makeKey());
  mockedListRequestLogs.mockResolvedValue({ items: [], total: 0 } as never);
  mockedGetRequestDetail.mockResolvedValue(null as never);
  mockedGetOwner.mockResolvedValue(null as never);
  mockedGetFilterOptions.mockResolvedValue({ models: [], providers: [] } as never);
  mockedGetCachedSummary.mockResolvedValue(null as never);
});

// ── A. 登录端点 ────────────────────────────────────────────────────────────

describe('POST /admin/auth/login（loginType=key 密钥登录）', () => {
  function loginApp() {
    const app = new Hono();
    app.route('/admin/auth', adminAuth);
    return app;
  }

  async function keyLogin(username = 'zhang-san', password = 'usr_sk_valid') {
    return loginApp().request('/admin/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password, loginType: 'key' }),
    });
  }

  it('identifier + 关联密钥 → 200，JWT role=user 且 user 带 identifier', async () => {
    const res = await keyLogin();
    expect(res.status).toBe(200);
    const { data } = (await res.json()) as {
      data: { token: string; user: { role: string; identifier: string; id: number } };
    };
    expect(data.user.role).toBe('user');
    expect(data.user.identifier).toBe('zhang-san');
    expect(data.user.id).toBe(1);

    // JWT payload：sub=网关用户 id、role='user'、identifier 随行。
    const payload = JSON.parse(
      Buffer.from(data.token.split('.')[1], 'base64url').toString('utf8'),
    );
    expect(payload.sub).toBe('1');
    expect(payload.role).toBe('user');
    expect(payload.identifier).toBe('zhang-san');
  });

  it('密钥不属于该用户（关联到别人）→ 401', async () => {
    mockedValidateApiKey.mockResolvedValue(makeKey({ userId: 999 }));
    const res = await keyLogin();
    expect(res.status).toBe(401);
  });

  it('密钥 revoked/expired（validateApiKey 拒绝）→ 401', async () => {
    mockedValidateApiKey.mockResolvedValue(null);
    const res = await keyLogin();
    expect(res.status).toBe(401);
  });

  it('用户标识不存在 → 401', async () => {
    userRows = [];
    const res = await keyLogin('nobody');
    expect(res.status).toBe(401);
    // 用户都查不到时不应再碰密钥表。
    expect(mockedValidateApiKey).not.toHaveBeenCalled();
  });

  it('用户 disabled → 401（quota_exceeded 才放行，disabled 属于封禁）', async () => {
    userRows = [{ ...gatewayUser, status: 'disabled' }];
    const res = await keyLogin();
    expect(res.status).toBe(401);
  });

  it('quota_exceeded 用户仍可登录（只是额度用完，允许看日志）', async () => {
    userRows = [{ ...gatewayUser, status: 'quota_exceeded' }];
    const res = await keyLogin();
    expect(res.status).toBe(200);
  });

  it('不带 loginType 走原管理员密码分支（不触发密钥校验）', async () => {
    userRows = []; // admin_users 查无此管理员 → verifyPassword 返 null
    const res = await loginApp().request('/admin/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'whatever' }),
    });
    expect(res.status).toBe(401);
    expect(mockedValidateApiKey).not.toHaveBeenCalled();
  });

  it('智能识别：不带 loginType 但密码带 usr_sk_ 前缀 → 自动走密钥登录', async () => {
    const res = await loginApp().request('/admin/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'zhang-san', password: 'usr_sk_auto-detect' }),
    });
    expect(res.status).toBe(200);
    expect(mockedValidateApiKey).toHaveBeenCalledWith('usr_sk_auto-detect');
    const { data } = (await res.json()) as { data: { user: { role: string } } };
    expect(data.user.role).toBe('user');
  });

  it('智能识别：密钥前缀错误的密码按管理员分支处理', async () => {
    userRows = []; // 管理员分支查无此人 → 401（而非误走密钥登录）
    const res = await loginApp().request('/admin/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'sk-not-a-gateway-key' }),
    });
    expect(res.status).toBe(401);
    expect(mockedValidateApiKey).not.toHaveBeenCalled();
  });

  it('change-password 拒绝 role=user token（sub=users.id，不是 admin_users）', async () => {
    const login = await keyLogin();
    const { data } = (await login.json()) as { data: { token: string } };
    const res = await loginApp().request('/admin/auth/change-password', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${data.token}`,
      },
      body: JSON.stringify({ currentPassword: 'a', newPassword: 'b12345678' }),
    });
    expect(res.status).toBe(403);
  });
});

// ── B. authMiddleware 解析 role=user JWT ─────────────────────────────────

describe('authMiddleware 对 role=user JWT 的上下文解析', () => {
  it('mode=admin + adminRole=user + userId=网关用户 id', async () => {
    const login = await new Hono().route('/admin/auth', adminAuth).request('/admin/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'zhang-san', password: 'usr_sk_x', loginType: 'key' }),
    });
    const { data } = (await login.json()) as { data: { token: string } };

    const app = new Hono();
    app.use('*', authMiddleware);
    app.all('/admin/echo', (c) => c.json({ auth: c.get('auth') }));

    const res = await app.request('/admin/echo', {
      headers: { Authorization: `Bearer ${data.token}` },
    });
    expect(res.status).toBe(200);
    const { auth } = (await res.json()) as { auth: AuthContext };
    expect(auth.mode).toBe('admin');
    expect(auth.adminRole).toBe('user');
    expect(auth.userId).toBe(1);
    expect(auth.adminIdentifier).toBe('zhang-san');
  });
});

// ── C. adminAuthMiddleware 路径白名单 ─────────────────────────────────────

describe('adminAuthMiddleware 密钥登录白名单', () => {
  function gateApp(auth: Partial<AuthContext>) {
    const app = new Hono();
    app.use('*', async (_c, next) => {
      _c.set('auth', { mode: 'admin', keyId: 0, ...auth } as AuthContext);
      await next();
    });
    app.use('*', adminAuthMiddleware);
    app.all('*', (c) => c.json({ ok: true, path: c.req.path }));
    return app;
  }

  const userAuth = { adminRole: 'user' as const, userId: 1, adminUsername: '张三' };

  it.each([
    ['/admin/logs'],
    ['/admin/logs/'],
    ['/admin/logs/abc-123'],
    ['/admin/logs/abc-123/summary'],
    ['/admin/logs/filter-options'],
    ['/admin/reports'],
    ['/admin/reports/overview'],
    ['/admin/reports/trends'],
  ])('user token 放行 %s', async (path) => {
    const res = await gateApp(userAuth).request(path);
    expect(res.status).toBe(200);
  });

  it.each([
    ['/admin/users'],
    ['/admin/api-keys'],
    ['/admin/settings'],
    ['/admin/analysis/chat'],
    ['/admin/quotas/users/1'],
    ['/admin/logs/archive'], // 白名单前缀下的个例回收：运维操作
    ['/admin/logsfoo'], // 前缀串路由不得误放行
    ['/admin/reportsfoo'],
    ['/admin/auth/me'],
  ])('user token 拒绝 %s', async (path) => {
    const res = await gateApp(userAuth).request(path);
    expect(res.status).toBe(403);
  });

  it('管理员 token 不受限（任意管理路径放行）', async () => {
    const res = await gateApp({ adminRole: 'admin' as const }).request('/admin/users');
    expect(res.status).toBe(200);
  });

  it('非 admin mode（API key）仍被拒', async () => {
    const res = await gateApp({ mode: 'user' as const, keyId: 5 }).request('/admin/logs');
    expect(res.status).toBe(403);
  });
});

// ── D. logs 路由数据范围 ──────────────────────────────────────────────────

describe('GET /admin/logs 密钥登录强制 userId', () => {
  function logsApp(auth: Partial<AuthContext>) {
    const app = new Hono();
    app.use('*', async (_c, next) => {
      _c.set('auth', { mode: 'admin', keyId: 0, ...auth } as AuthContext);
      await next();
    });
    app.use('*', adminAuthMiddleware);
    app.route('/admin/logs', adminLogs);
    return app;
  }

  it('客户端传别人的 userId 被覆盖为自己的', async () => {
    const res = await logsApp({ adminRole: 'user' as const, userId: 1 }).request(
      '/admin/logs?userId=999',
    );
    expect(res.status).toBe(200);
    expect(mockedListRequestLogs).toHaveBeenCalledTimes(1);
    const filters = mockedListRequestLogs.mock.calls[0][0];
    expect(filters.userId).toBe(1);
  });

  it('不传 userId 也被钉在自己身上', async () => {
    await logsApp({ adminRole: 'user' as const, userId: 1 }).request('/admin/logs');
    expect(mockedListRequestLogs.mock.calls[0][0].userId).toBe(1);
  });

  it('管理员 token 的 userId 过滤原样生效', async () => {
    await logsApp({ adminRole: 'admin' as const }).request('/admin/logs?userId=999');
    expect(mockedListRequestLogs.mock.calls[0][0].userId).toBe(999);
  });

  it('管理员 token 不传 userId 则不过滤', async () => {
    await logsApp({ adminRole: 'admin' as const }).request('/admin/logs');
    expect(mockedListRequestLogs.mock.calls[0][0].userId).toBeUndefined();
  });

  it('filter-options 对密钥登录可用（仅模型/服务商名单，无实体数据）', async () => {
    const res = await logsApp({ adminRole: 'user' as const, userId: 1 }).request(
      '/admin/logs/filter-options',
    );
    expect(res.status).toBe(200);
    expect(mockedGetFilterOptions).toHaveBeenCalledTimes(1);
  });
});

describe('日志详情/小结归属校验（role=user）', () => {
  function logsApp(auth: Partial<AuthContext>) {
    const app = new Hono();
    app.use('*', async (_c, next) => {
      _c.set('auth', { mode: 'admin', keyId: 0, ...auth } as AuthContext);
      await next();
    });
    app.use('*', adminAuthMiddleware);
    app.route('/admin/logs', adminLogs);
    return app;
  }

  it('别人的 requestId → 404 且不触详情查询（不透露存在性）', async () => {
    mockedGetOwner.mockResolvedValue(999 as never);
    const res = await logsApp({ adminRole: 'user' as const, userId: 1 }).request(
      '/admin/logs/req-other',
    );
    expect(res.status).toBe(404);
    expect(mockedGetRequestDetail).not.toHaveBeenCalled();
    expect(mockedGetCachedSummary).not.toHaveBeenCalled();
  });

  it('无主日志（dedicated，userId=NULL）→ 404', async () => {
    mockedGetOwner.mockResolvedValue(null as never);
    const res = await logsApp({ adminRole: 'user' as const, userId: 1 }).request(
      '/admin/logs/req-dedicated',
    );
    expect(res.status).toBe(404);
  });

  it('自己的 requestId → 200 正常返回详情', async () => {
    mockedGetOwner.mockResolvedValue(1 as never);
    mockedGetRequestDetail.mockResolvedValue({ requestId: 'req-me' } as never);
    const res = await logsApp({ adminRole: 'user' as const, userId: 1 }).request(
      '/admin/logs/req-me',
    );
    expect(res.status).toBe(200);
    expect(mockedGetRequestDetail).toHaveBeenCalledWith('req-me');
  });

  it('summary 同样受归属校验', async () => {
    mockedGetOwner.mockResolvedValue(999 as never);
    const res = await logsApp({ adminRole: 'user' as const, userId: 1 }).request(
      '/admin/logs/req-other/summary',
      { method: 'POST', body: '{}' },
    );
    expect(res.status).toBe(404);
  });

  it('管理员 token 不做归属校验', async () => {
    mockedGetRequestDetail.mockResolvedValue({ requestId: 'req-any' } as never);
    const res = await logsApp({ adminRole: 'admin' as const }).request('/admin/logs/req-any');
    expect(res.status).toBe(200);
    expect(mockedGetOwner).not.toHaveBeenCalled();
  });
});

// ── E. reports 路由数据范围 ───────────────────────────────────────────────

describe('报表端点密钥登录强制 userId', () => {
  function reportsApp(auth: Partial<AuthContext>) {
    const app = new Hono();
    app.use('*', async (_c, next) => {
      _c.set('auth', { mode: 'admin', keyId: 0, ...auth } as AuthContext);
      await next();
    });
    app.use('*', adminAuthMiddleware);
    app.route('/admin/reports', adminReports);
    return app;
  }

  it('overview：客户端 userId 被覆盖', async () => {
    const res = await reportsApp({ adminRole: 'user' as const, userId: 1 }).request(
      '/admin/reports/overview?userId=999',
    );
    expect(res.status).toBe(200);
    expect(mockedGetReportOverview.mock.calls[0][0].userId).toBe(1);
  });

  it('trends：同样被覆盖（含 granularity 透传）', async () => {
    await reportsApp({ adminRole: 'user' as const, userId: 1 }).request(
      '/admin/reports/trends?userId=999&granularity=hour',
    );
    expect(mockedGetReportTrends.mock.calls[0][0]).toMatchObject({
      userId: 1,
      granularity: 'hour',
    });
  });

  it('管理员 token 的 userId 过滤原样生效', async () => {
    await reportsApp({ adminRole: 'admin' as const }).request('/admin/reports/overview?userId=999');
    expect(mockedGetReportOverview.mock.calls[0][0].userId).toBe(999);
  });
});
