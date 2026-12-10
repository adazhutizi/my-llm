import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import bcrypt from 'bcrypt';

// ── 模块 mock ─────────────────────────────────────────────────────────────
// 分组管理员（role='group_admin'）的越权红线测试：登录签发 JWT groupIds、
// 白名单、logs/reports/api-keys 列表强制 groupIds 注入、详情/配额/UA/限流
// 归属校验、admins 管理路由的分组分配校验、分组删除清分配。

// 密钥登录验证不涉及本文件（detectKeyMode 供登录路由智能识别，内联真实逻辑）。
vi.mock('../src/services/api-key.js', () => ({
  validateApiKey: vi.fn(),
  detectKeyMode: (key: string) =>
    typeof key === 'string'
      ? ['usr_sk_', 'app_sk_', 'adm_sk_', 'ded_sk_'].find((p) => key.startsWith(p)) != null
        ? ('user' as const)
        : null
      : null,
}));

// getDb 的查询链按「表对象引用」分派行；tableFilters 支持按测试模拟点查
// （mock 不解析 drizzle 条件，等值点查用行过滤器表达，如 users.id = N）。
// insert/delete/update/transaction 供 admin-auth 服务的分组分配写入与
// user-groups 的删除事务使用（记录调用供断言）。
import {
  apiKeys as apiKeysTable,
  users as usersTable,
  adminUsers as adminUsersTable,
  adminGroupAssignments as assignmentsTable,
  uaPolicies as uaPoliciesTable,
} from '../src/db/schema.js';

const tableRows = new Map<unknown, Record<string, unknown>[]>();
const tableFilters = new Map<unknown, (row: Record<string, unknown>) => boolean>();
const deletedTables: unknown[] = [];

vi.mock('../src/db/index.js', () => ({
  getDb: vi.fn(() => ({
    select: () => ({
      from: (table: unknown) => ({
        where: () => {
          const rows = (tableRows.get(table) ?? []).filter(
            tableFilters.get(table) ?? (() => true),
          );
          // 点查 `.where(...).limit(1)`、列表 `.where(...)` 直接 await、以及
          // getAdminGroupIds 的 `.where(...).orderBy(...)` 三种消费形态。
          const chain = {
            limit: async () => rows,
            orderBy: () => chain,
            then: (
              onFulfilled: (r: unknown) => unknown,
              onRejected: (e: unknown) => unknown,
            ) => Promise.resolve(rows).then(onFulfilled, onRejected),
          };
          return chain;
        },
      }),
    }),
    update: () => ({ set: () => ({ where: async () => {} }) }),
    insert: () => ({
      values: () => ({
        onDuplicateKeyUpdate: () => ({
          then: (
            onFulfilled: (r: unknown) => unknown,
            onRejected: (e: unknown) => unknown,
          ) => Promise.resolve(undefined).then(onFulfilled, onRejected),
        }),
      }),
    }),
    delete: (table: unknown) => ({
      where: async () => {
        deletedTables.push(table);
      },
    }),
    transaction: async (fn: (tx: unknown) => Promise<void>) =>
      fn({
        update: () => ({ set: () => ({ where: async () => {} }) }),
        delete: (table: unknown) => ({
          where: async () => {
            deletedTables.push(table);
          },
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

// quotas 路由的用量/限流/模型聚合全部走 services/quota（含 Redis 缓存）——mock。
vi.mock('../src/services/quota.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/quota.js')>();
  return {
    ...actual,
    getRateLimitConfig: vi.fn(async () => null),
    sumTokensUsed: vi.fn(async () => 0),
    getUsageByModelForKey: vi.fn(async () => []),
    getDayStart: () => new Date(),
    getMonthStart: () => new Date(),
    getPrevMonthStart: () => new Date(),
  };
});

vi.mock('../src/services/ua-policy.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/ua-policy.js')>();
  return { ...actual, invalidateUaPolicyConfig: vi.fn(async () => {}) };
});

vi.mock('../src/services/quota-cache.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/quota-cache.js')>();
  return { ...actual, invalidateRateLimitConfig: vi.fn(async () => {}) };
});

// logs 仓储（路由 + admin-auth.ts 的 formatUtcDateTime 共用此模块）。
vi.mock('../src/db/repositories/logs.js', () => ({
  formatUtcDateTime: (d: Date) => d.toISOString().slice(0, 19).replace('T', ' '),
  listRequestLogs: vi.fn(),
  getRequestDetail: vi.fn(),
  getRequestLogOwnerId: vi.fn(),
  getLogFilterOptions: vi.fn(),
  runLogArchive: vi.fn(),
}));

vi.mock('../src/services/log-summary.js', () => ({
  generateLogSummary: vi.fn(),
  getCachedSummary: vi.fn(async () => null),
}));

vi.mock('../src/db/repositories/api-keys.js', () => ({
  listApiKeys: vi.fn(),
  getApiKeyById: vi.fn(),
  revokeApiKey: vi.fn(),
  regenerateApiKey: vi.fn(),
  deleteApiKey: vi.fn(),
  updateApiKey: vi.fn(),
  getApiKeySecret: vi.fn(),
  providerExists: vi.fn(),
  setApiKeyBorrow: vi.fn(),
  clearApiKeyBorrow: vi.fn(),
  getDedicatedCredentialSnapshot: vi.fn(),
  getProviderDefaultKey: vi.fn(),
}));

vi.mock('../src/db/repositories/reports.js', () => ({
  getReportOverview: vi.fn(async () => ({})),
  getReportTrends: vi.fn(async () => []),
  getReportByModel: vi.fn(async () => []),
  getReportByProvider: vi.fn(async () => []),
  getReportByStatus: vi.fn(async () => []),
}));

// 概览页数据源（分组管理员视角）：usage 聚合 / 用户列表 / 分组列表——
// 注入语义用 mock 断言（不落库）；user-groups 保留 deleteUserGroup 真实
// 实现（事务清理组用 getDb mock 断言）。
vi.mock('../src/db/repositories/usage.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/db/repositories/usage.js')>();
  return {
    ...actual,
    getUsageOverview: vi.fn(async () => ({})),
    getUsageTrends: vi.fn(async () => []),
  };
});

vi.mock('../src/db/repositories/users.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/db/repositories/users.js')>();
  return { ...actual, listUsers: vi.fn(async () => ({ items: [], total: 0 })) };
});

vi.mock('../src/db/repositories/user-groups.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/db/repositories/user-groups.js')>();
  return { ...actual, listUserGroups: vi.fn(async () => []) };
});

// admin-auth 服务：verifyPassword/verifyJwtToken 用真实实现（登录/JWT 契约），
// 管理员 CRUD mock（admins 路由测试断言透传语义，不落库）。missingGroupIds
// 默认「全部存在」，个别用例改写行为模拟分组不存在。
vi.mock('../src/services/admin-auth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/admin-auth.js')>();
  return {
    ...actual,
    listAdmins: vi.fn(),
    getAdminById: vi.fn(),
    createAdmin: vi.fn(),
    updateAdmin: vi.fn(),
    resetAdminPassword: vi.fn(),
    deleteAdmin: vi.fn(),
    countSuperAdmins: vi.fn(async () => 2),
    missingGroupIds: vi.fn(async () => []),
  };
});

import { adminAuth } from '../src/routes/admin/auth.js';
import { adminLogs } from '../src/routes/admin/logs.js';
import { adminReports } from '../src/routes/admin/reports.js';
import { adminApiKeys } from '../src/routes/admin/api-keys.js';
import { adminQuotas } from '../src/routes/admin/quotas.js';
import { adminUaPolicies } from '../src/routes/admin/ua-policies.js';
import { adminRateLimits } from '../src/routes/admin/rate-limits.js';
import { adminAdmins } from '../src/routes/admin/admins.js';
import { adminUsage } from '../src/routes/admin/usage.js';
import { adminUsers as adminUsersRoute } from '../src/routes/admin/users.js';
import { adminUserGroups } from '../src/routes/admin/user-groups.js';
import { adminAuthMiddleware, superAdminGuard } from '../src/middleware/admin-auth.js';
import { authMiddleware } from '../src/middleware/auth.js';
import type { AuthContext } from '../src/middleware/auth.js';
import {
  listRequestLogs,
  getRequestDetail,
  getRequestLogOwnerId,
  getLogFilterOptions,
} from '../src/db/repositories/logs.js';
import { listApiKeys, getApiKeyById, getApiKeySecret } from '../src/db/repositories/api-keys.js';
import { getReportOverview, getReportTrends } from '../src/db/repositories/reports.js';
import { getUsageOverview, getUsageTrends } from '../src/db/repositories/usage.js';
import { listUsers } from '../src/db/repositories/users.js';
import { listUserGroups } from '../src/db/repositories/user-groups.js';
import {
  getAdminById,
  createAdmin,
  updateAdmin,
  missingGroupIds,
} from '../src/services/admin-auth.js';
import { deleteUserGroup } from '../src/db/repositories/user-groups.js';

const mockedListRequestLogs = vi.mocked(listRequestLogs);
const mockedGetRequestDetail = vi.mocked(getRequestDetail);
const mockedGetOwner = vi.mocked(getRequestLogOwnerId);
const mockedGetFilterOptions = vi.mocked(getLogFilterOptions);
const mockedListApiKeys = vi.mocked(listApiKeys);
const mockedGetApiKeyById = vi.mocked(getApiKeyById);
const mockedGetApiKeySecret = vi.mocked(getApiKeySecret);
const mockedGetReportOverview = vi.mocked(getReportOverview);
const mockedGetReportTrends = vi.mocked(getReportTrends);
const mockedGetUsageOverview = vi.mocked(getUsageOverview);
const mockedGetUsageTrends = vi.mocked(getUsageTrends);
const mockedListUsers = vi.mocked(listUsers);
const mockedListUserGroups = vi.mocked(listUserGroups);
const mockedGetAdminById = vi.mocked(getAdminById);
const mockedCreateAdmin = vi.mocked(createAdmin);
const mockedUpdateAdmin = vi.mocked(updateAdmin);
const mockedMissingGroupIds = vi.mocked(missingGroupIds);

// ── 测试数据 ───────────────────────────────────────────────────────────────

const GROUP_ADMIN_PASSWORD = 'ga-password-1';
const groupAdminRow = {
  id: 7,
  username: 'group-admin',
  passwordHash: bcrypt.hashSync(GROUP_ADMIN_PASSWORD, 4),
  role: 'group_admin',
  status: 'active',
};

/** 辖管分组 1、2；分组 3 未辖。 */
const assignmentRows = [
  { id: 101, adminUserId: 7, groupId: 1 },
  { id: 102, adminUserId: 7, groupId: 2 },
];

/** 网关用户：张三=组1（辖内）、李四=组3（辖外）、王五=无组。 */
const memberRow = (id: number, groupId: number | null, username: string) => ({
  id,
  username,
  identifier: `id-${id}`,
  status: 'active',
  groupId,
});

const apiKeyRow = (id: number, userId: number | null) =>
  ({ id, userId, status: 'active', permissions: null, mode: 'user' }) as Record<string, unknown>;

beforeEach(() => {
  vi.clearAllMocks();
  tableRows.clear();
  tableFilters.clear();
  deletedTables.length = 0;
  tableRows.set(adminUsersTable, [{ ...groupAdminRow }]);
  tableRows.set(assignmentsTable, assignmentRows.map((r) => ({ ...r })));
  tableRows.set(usersTable, [
    memberRow(1, 1, '张三'),
    memberRow(2, 3, '李四'),
    memberRow(3, null, '王五'),
  ]);
  tableRows.set(apiKeysTable, [apiKeyRow(11, 1)]);

  mockedListRequestLogs.mockResolvedValue({ items: [], total: 0 } as never);
  mockedGetRequestDetail.mockResolvedValue(null as never);
  mockedGetOwner.mockResolvedValue(null as never);
  mockedGetFilterOptions.mockResolvedValue({ models: [], providers: [] } as never);
  mockedListApiKeys.mockResolvedValue({ items: [], total: 0 } as never);
  mockedGetApiKeyById.mockResolvedValue(null as never);
  mockedGetApiKeySecret.mockResolvedValue('usr_sk_plaintext' as never);
  mockedGetAdminById.mockResolvedValue({ ...groupAdminRow } as never);
});

/** 分组管理员 token 的 auth 上下文（辖组 1、2）。 */
const groupAdminAuth = {
  adminRole: 'group_admin' as const,
  adminUserId: 7,
  adminUsername: 'group-admin',
  adminGroupIds: [1, 2],
};

function appWith(auth: Partial<AuthContext>, ...routes: ((app: Hono) => unknown)[]) {
  const app = new Hono();
  app.use('*', async (_c, next) => {
    _c.set('auth', { mode: 'admin', keyId: 0, ...auth } as AuthContext);
    await next();
  });
  app.use('*', adminAuthMiddleware);
  for (const mount of routes) mount(app);
  return app;
}

// ── A. 登录与 JWT ──────────────────────────────────────────────────────────

describe('POST /admin/auth/login（分组管理员密码登录）', () => {
  it('密码正确 → 200，JWT role=group_admin 且带 groupIds 快照', async () => {
    const res = await new Hono().route('/admin/auth', adminAuth).request('/admin/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'group-admin', password: GROUP_ADMIN_PASSWORD }),
    });
    expect(res.status).toBe(200);
    const { data } = (await res.json()) as {
      data: { token: string; user: { role: string; groupIds: number[] } };
    };
    expect(data.user.role).toBe('group_admin');
    expect(data.user.groupIds).toEqual([1, 2]);

    const payload = JSON.parse(
      Buffer.from(data.token.split('.')[1], 'base64url').toString('utf8'),
    );
    expect(payload.role).toBe('group_admin');
    expect(payload.sub).toBe('7'); // admin_users.id
    expect(payload.groupIds).toEqual([1, 2]);
  });

  it('无任何分组分配 → groupIds=[]（可登录但查询侧恒空）', async () => {
    tableRows.set(assignmentsTable, []);
    const res = await new Hono().route('/admin/auth', adminAuth).request('/admin/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'group-admin', password: GROUP_ADMIN_PASSWORD }),
    });
    expect(res.status).toBe(200);
    const { data } = (await res.json()) as { data: { user: { groupIds: number[] } } };
    expect(data.user.groupIds).toEqual([]);
  });

  it('密码错误 → 401', async () => {
    const res = await new Hono().route('/admin/auth', adminAuth).request('/admin/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'group-admin', password: 'wrong-password' }),
    });
    expect(res.status).toBe(401);
  });
});

// ── B. authMiddleware 解析 ────────────────────────────────────────────────

describe('authMiddleware 对 role=group_admin JWT 的上下文解析', () => {
  it('adminGroupIds=分组快照；userId 绝不设置（sub 是 admin_users.id）', async () => {
    const login = await new Hono().route('/admin/auth', adminAuth).request('/admin/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'group-admin', password: GROUP_ADMIN_PASSWORD }),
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
    expect(auth.adminRole).toBe('group_admin');
    expect(auth.adminGroupIds).toEqual([1, 2]);
    // admin_users.id 与 users.id 空间重叠，绝不能复用 userId 判归属。
    expect(auth.userId).toBeUndefined();
  });
});

// ── C. 路径白名单 ──────────────────────────────────────────────────────────

describe('adminAuthMiddleware 分组管理员白名单', () => {
  function gateApp() {
    const app = new Hono();
    app.use('*', async (_c, next) => {
      _c.set('auth', { mode: 'admin', keyId: 0, ...groupAdminAuth } as AuthContext);
      await next();
    });
    app.use('*', adminAuthMiddleware);
    app.all('*', (c) => c.json({ ok: true }));
    return app;
  }

  it.each([
    ['/admin/logs'],
    ['/admin/logs/abc-123'],
    ['/admin/logs/abc-123/summary'],
    ['/admin/logs/filter-options'],
    ['/admin/reports/overview'],
    ['/admin/api-keys'],
    ['/admin/api-keys/11'],
    ['/admin/api-keys/11/secret'],
    ['/admin/quotas/api_keys/11'],
    ['/admin/ua-policies'],
    ['/admin/rate-limits'],
    // 概览页数据源（group_admin 专属，roles 限定）
    ['/admin/usage/overview'],
    ['/admin/usage/trends'],
    ['/admin/users'],
    ['/admin/user-groups'],
  ])('放行 %s（GET）', async (path) => {
    const res = await gateApp().request(path);
    expect(res.status).toBe(200);
  });

  it.each([
    ['/admin/settings'],
    ['/admin/analysis/chat'],
    ['/admin/admins'],
    ['/admin/logs/archive'],
    ['/admin/logsfoo'],
    // /admin/usage 只放行 overview/trends 两个精确端点：其余（by-model 等）
    // 无 groupIds 收口，按前缀放行会越权泄露非辖组成员数据。
    ['/admin/usage/by-model'],
    ['/admin/usage/by-app-user'],
    // /admin/users/*：详情端点（带用量汇总）不开放，最小放行面。
    ['/admin/users/5'],
  ])('拒绝 %s', async (path) => {
    const res = await gateApp().request(path);
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain('分组管理员');
  });

  it.each([
    ['POST', '/admin/api-keys'],
    ['PATCH', '/admin/api-keys/11'],
    ['DELETE', '/admin/api-keys/11'],
    ['PUT', '/admin/ua-policies'],
    ['POST', '/admin/quotas/api_keys/11/restore'],
    // 概览数据端点同样 GET-only
    ['POST', '/admin/users'],
    ['PATCH', '/admin/user-groups/1'],
    ['DELETE', '/admin/user-groups/1'],
  ])('只读前缀的写方法拒绝：%s %s', async (method, path) => {
    const res = await gateApp().request(path, { method });
    expect(res.status).toBe(403);
  });

  it('group_admin 专属端点对密钥登录 user → 403（roles 限定，user 无概览）', async () => {
    const app = new Hono();
    app.use('*', async (_c, next) => {
      _c.set('auth', { mode: 'admin', keyId: 0, adminRole: 'user', userId: 1 } as AuthContext);
      await next();
    });
    app.use('*', adminAuthMiddleware);
    app.all('*', (c) => c.json({ ok: true }));
    for (const path of ['/admin/usage/overview', '/admin/usage/trends', '/admin/users', '/admin/user-groups']) {
      const res = await app.request(path);
      expect(res.status).toBe(403);
    }
  });

  it('superAdminGuard：分组管理员不可进管理员管理路由', async () => {
    const app = new Hono();
    app.use('*', async (_c, next) => {
      _c.set('auth', { mode: 'admin', keyId: 0, ...groupAdminAuth } as AuthContext);
      await next();
    });
    app.use('*', superAdminGuard);
    app.get('/admin/admins', (c) => c.json({ ok: true }));
    const res = await app.request('/admin/admins');
    expect(res.status).toBe(403);
  });
});

// ── D. logs 路由数据范围 ───────────────────────────────────────────────────

describe('GET /admin/logs 分组管理员强制 groupIds', () => {
  const mountLogs = (app: Hono) => app.route('/admin/logs', adminLogs);

  it('客户端传 userId 也原样透传（与 groupIds AND 交集，传别人的 id 只会空结果）', async () => {
    const res = await appWith(groupAdminAuth, mountLogs).request('/admin/logs?userId=999');
    expect(res.status).toBe(200);
    const filters = mockedListRequestLogs.mock.calls[0][0];
    expect(filters.groupIds).toEqual([1, 2]);
    expect(filters.userId).toBe(999);
  });

  it('不传任何参数也注入 groupIds', async () => {
    await appWith(groupAdminAuth, mountLogs).request('/admin/logs');
    expect(mockedListRequestLogs.mock.calls[0][0].groupIds).toEqual([1, 2]);
  });

  it('辖组为空（分组全被删）→ 注入空数组（查询侧恒空）', async () => {
    await appWith({ ...groupAdminAuth, adminGroupIds: [] }, mountLogs).request('/admin/logs');
    expect(mockedListRequestLogs.mock.calls[0][0].groupIds).toEqual([]);
  });

  it('管理员 token 不注入（行为不变）', async () => {
    await appWith({ adminRole: 'admin' as const }, mountLogs).request('/admin/logs');
    expect(mockedListRequestLogs.mock.calls[0][0].groupIds).toBeUndefined();
  });

  it('filter-options 可用（仅模型/服务商名单）', async () => {
    const res = await appWith(groupAdminAuth, mountLogs).request('/admin/logs/filter-options');
    expect(res.status).toBe(200);
    expect(mockedGetFilterOptions).toHaveBeenCalledTimes(1);
  });
});

describe('日志详情/小结归属校验（role=group_admin）', () => {
  const mountLogs = (app: Hono) => app.route('/admin/logs', adminLogs);

  /** 把 users 表模拟成「只剩 id=N 的行」——userInGroups 的主键点查视角。 */
  function onlyUser(id: number) {
    const rows = tableRows.get(usersTable) ?? [];
    const row = rows.find((r) => r.id === id);
    tableRows.set(usersTable, row ? [row] : []);
  }

  it('辖组成员（组1）的 requestId → 200', async () => {
    mockedGetOwner.mockResolvedValue(1 as never);
    onlyUser(1);
    mockedGetRequestDetail.mockResolvedValue({ requestId: 'req-in' } as never);
    const res = await appWith(groupAdminAuth, mountLogs).request('/admin/logs/req-in');
    expect(res.status).toBe(200);
  });

  it('辖外分组（组3）成员的 requestId → 404（不透露存在性）', async () => {
    mockedGetOwner.mockResolvedValue(2 as never);
    onlyUser(2);
    const res = await appWith(groupAdminAuth, mountLogs).request('/admin/logs/req-out');
    expect(res.status).toBe(404);
  });

  it('无组用户的 requestId → 404', async () => {
    mockedGetOwner.mockResolvedValue(3 as never);
    onlyUser(3);
    const res = await appWith(groupAdminAuth, mountLogs).request('/admin/logs/req-ungrouped');
    expect(res.status).toBe(404);
  });

  it('无主日志（dedicated，userId=NULL）→ 404', async () => {
    mockedGetOwner.mockResolvedValue(null as never);
    const res = await appWith(groupAdminAuth, mountLogs).request('/admin/logs/req-dedicated');
    expect(res.status).toBe(404);
  });

  it('summary 同样受归属校验', async () => {
    mockedGetOwner.mockResolvedValue(2 as never);
    onlyUser(2);
    const res = await appWith(groupAdminAuth, mountLogs).request('/admin/logs/req-out/summary', {
      method: 'POST',
      body: '{}',
    });
    expect(res.status).toBe(404);
  });

  it('管理员 token 不做归属校验', async () => {
    mockedGetOwner.mockResolvedValue(999 as never);
    mockedGetRequestDetail.mockResolvedValue({ requestId: 'req-any' } as never);
    const res = await appWith({ adminRole: 'admin' as const }, mountLogs).request('/admin/logs/req-any');
    expect(res.status).toBe(200);
    expect(mockedGetOwner).not.toHaveBeenCalled();
  });
});

// ── E. reports 路由数据范围 ────────────────────────────────────────────────

describe('报表端点分组管理员强制 groupIds', () => {
  const mountReports = (app: Hono) => app.route('/admin/reports', adminReports);

  it('overview：注入 groupIds（客户端 userId 原样透传成交集）', async () => {
    const res = await appWith(groupAdminAuth, mountReports).request(
      '/admin/reports/overview?userId=999',
    );
    expect(res.status).toBe(200);
    expect(mockedGetReportOverview.mock.calls[0][0].groupIds).toEqual([1, 2]);
    expect(mockedGetReportOverview.mock.calls[0][0].userId).toBe(999);
  });

  it('trends：同样注入（含 granularity 透传）', async () => {
    await appWith(groupAdminAuth, mountReports).request('/admin/reports/trends?granularity=hour');
    expect(mockedGetReportTrends.mock.calls[0][0]).toMatchObject({
      groupIds: [1, 2],
      granularity: 'hour',
    });
  });

  it('管理员 token 不注入', async () => {
    await appWith({ adminRole: 'admin' as const }, mountReports).request('/admin/reports/overview');
    expect(mockedGetReportOverview.mock.calls[0][0].groupIds).toBeUndefined();
  });
});

// ── F. 密钥列表与明文（role='group_admin'）────────────────────────────────

describe('GET /admin/api-keys 分组管理员只读访问', () => {
  const mountKeys = (app: Hono) => app.route('/admin/api-keys', adminApiKeys);

  const keyRow = (userId: number | null) =>
    ({ id: 11, keyPrefix: 'usr_sk_x', mode: 'user', name: 'K1', status: 'active', userId }) as never;

  function onlyUser(id: number) {
    const rows = tableRows.get(usersTable) ?? [];
    const row = rows.find((r) => r.id === id);
    tableRows.set(usersTable, row ? [row] : []);
  }

  it('列表强制注入 groupIds（客户端 userId 透传成交集）', async () => {
    const res = await appWith(groupAdminAuth, mountKeys).request('/admin/api-keys?userId=999');
    expect(res.status).toBe(200);
    expect(mockedListApiKeys.mock.calls[0][0].groupIds).toEqual([1, 2]);
    expect(mockedListApiKeys.mock.calls[0][0].userId).toBe(999);
  });

  it('辖组成员的密钥详情 → 200', async () => {
    mockedGetApiKeyById.mockResolvedValue(keyRow(1));
    onlyUser(1);
    const res = await appWith(groupAdminAuth, mountKeys).request('/admin/api-keys/11');
    expect(res.status).toBe(200);
  });

  it('辖外分组成员的密钥详情 → 404（不透露存在性）', async () => {
    mockedGetApiKeyById.mockResolvedValue(keyRow(2));
    onlyUser(2);
    const res = await appWith(groupAdminAuth, mountKeys).request('/admin/api-keys/11');
    expect(res.status).toBe(404);
  });

  it('无主密钥（app/admin/dedicated 无绑定用户）→ 404', async () => {
    mockedGetApiKeyById.mockResolvedValue(keyRow(null));
    const res = await appWith(groupAdminAuth, mountKeys).request('/admin/api-keys/11');
    expect(res.status).toBe(404);
  });

  it('明文端点 /secret：辖组成员的密钥 → 200 返回明文', async () => {
    mockedGetApiKeyById.mockResolvedValue(keyRow(1));
    onlyUser(1);
    const res = await appWith(groupAdminAuth, mountKeys).request('/admin/api-keys/11/secret');
    expect(res.status).toBe(200);
    expect(mockedGetApiKeySecret).toHaveBeenCalledWith(11);
  });

  it('明文端点 /secret：辖外成员的密钥 → 404', async () => {
    mockedGetApiKeyById.mockResolvedValue(keyRow(2));
    onlyUser(2);
    const res = await appWith(groupAdminAuth, mountKeys).request('/admin/api-keys/11/secret');
    expect(res.status).toBe(404);
    expect(mockedGetApiKeySecret).not.toHaveBeenCalled();
  });

  it('写方法一律 403（GET-only 白名单）', async () => {
    const app = appWith(groupAdminAuth, mountKeys);
    const post = await app.request('/admin/api-keys', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'user', userId: 1, name: 'x' }),
    });
    expect(post.status).toBe(403);
    const patch = await app.request('/admin/api-keys/11', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'x' }),
    });
    expect(patch.status).toBe(403);
  });

  it('管理员 token 不受影响：无注入、明文端点可用', async () => {
    mockedGetApiKeyById.mockResolvedValue(keyRow(1));
    const res = await appWith({ adminRole: 'admin' as const }, mountKeys).request(
      '/admin/api-keys/11/secret',
    );
    expect(res.status).toBe(200);
    await appWith({ adminRole: 'admin' as const }, mountKeys).request('/admin/api-keys');
    expect(mockedListApiKeys.mock.calls[0][0].groupIds).toBeUndefined();
  });
});

// ── G. 配额状态（role='group_admin'）──────────────────────────────────────

// ── G2. 概览页数据端点（usage 聚合 / 用户列表 / 分组列表）─────────────────

describe('GET /admin/usage/overview|trends 注入 groupIds（role=group_admin）', () => {
  const mountUsage = (app: Hono) => app.route('/admin/usage', adminUsage);

  it('overview 注入 groupIds（客户端 userId 原样透传，AND 交集语义）', async () => {
    const res = await appWith(groupAdminAuth, mountUsage).request('/admin/usage/overview?userId=999');
    expect(res.status).toBe(200);
    const filters = mockedGetUsageOverview.mock.calls[0][0];
    expect(filters.groupIds).toEqual([1, 2]);
    expect(filters.userId).toBe(999);
  });

  it('trends 注入 groupIds', async () => {
    await appWith(groupAdminAuth, mountUsage).request('/admin/usage/trends?granularity=day');
    expect(mockedGetUsageTrends.mock.calls[0][0].groupIds).toEqual([1, 2]);
  });

  it('辖组为空（分组全被删）→ 注入空数组（聚合恒空）', async () => {
    await appWith({ ...groupAdminAuth, adminGroupIds: [] }, mountUsage).request('/admin/usage/overview');
    expect(mockedGetUsageOverview.mock.calls[0][0].groupIds).toEqual([]);
  });

  it('管理员 token 不注入（行为不变）', async () => {
    await appWith({ adminRole: 'admin' as const }, mountUsage).request('/admin/usage/overview');
    expect(mockedGetUsageOverview.mock.calls[0][0].groupIds).toBeUndefined();
  });
});

describe('GET /admin/users 列表注入 groupIds（role=group_admin）', () => {
  const mountUsers = (app: Hono) => app.route('/admin/users', adminUsersRoute);

  it('注入 groupIds（客户端 search/groupId 原样透传，AND 交集语义）', async () => {
    const res = await appWith(groupAdminAuth, mountUsers).request('/admin/users?search=张&groupId=3');
    expect(res.status).toBe(200);
    // listUsers(pagination, search, groupId, groupIds)
    const call = mockedListUsers.mock.calls[0];
    expect(call[3]).toEqual([1, 2]);
    expect(call[1]).toBe('张');
    expect(call[2]).toBe(3);
  });

  it('不传任何参数也注入 groupIds', async () => {
    await appWith(groupAdminAuth, mountUsers).request('/admin/users');
    expect(mockedListUsers.mock.calls[0][3]).toEqual([1, 2]);
  });

  it('辖组为空 → 注入空数组', async () => {
    await appWith({ ...groupAdminAuth, adminGroupIds: [] }, mountUsers).request('/admin/users');
    expect(mockedListUsers.mock.calls[0][3]).toEqual([]);
  });

  it('管理员 token 不注入', async () => {
    await appWith({ adminRole: 'admin' as const }, mountUsers).request('/admin/users');
    expect(mockedListUsers.mock.calls[0][3]).toBeUndefined();
  });
});

describe('GET /admin/user-groups 过滤为辖管分组（role=group_admin）', () => {
  const mountGroups = (app: Hono) => app.route('/admin/user-groups', adminUserGroups);

  it('只返回辖管分组（辖外的组三被滤掉）', async () => {
    mockedListUserGroups.mockResolvedValue([
      { id: 1, name: '组一', description: null, memberCount: 3, createdAt: new Date(), updatedAt: new Date() },
      { id: 2, name: '组二', description: null, memberCount: 0, createdAt: new Date(), updatedAt: new Date() },
      { id: 3, name: '组三', description: null, memberCount: 5, createdAt: new Date(), updatedAt: new Date() },
    ] as never);
    const res = await appWith(groupAdminAuth, mountGroups).request('/admin/user-groups');
    expect(res.status).toBe(200);
    const { data } = (await res.json()) as { data: { id: number }[] };
    expect(data.map((g) => g.id)).toEqual([1, 2]);
  });

  it('辖组为空 → 空列表', async () => {
    mockedListUserGroups.mockResolvedValue([
      { id: 3, name: '组三', description: null, memberCount: 5, createdAt: new Date(), updatedAt: new Date() },
    ] as never);
    const res = await appWith({ ...groupAdminAuth, adminGroupIds: [] }, mountGroups).request('/admin/user-groups');
    const { data } = (await res.json()) as { data: unknown[] };
    expect(data).toEqual([]);
  });

  it('管理员 token 返回全部分组（不过滤）', async () => {
    mockedListUserGroups.mockResolvedValue([
      { id: 3, name: '组三', description: null, memberCount: 5, createdAt: new Date(), updatedAt: new Date() },
    ] as never);
    const res = await appWith({ adminRole: 'admin' as const }, mountGroups).request('/admin/user-groups');
    const { data } = (await res.json()) as { data: unknown[] };
    expect(data).toHaveLength(1);
  });
});

describe('GET /admin/quotas/:type/:id 分组管理员范围校验', () => {
  const mountQuotas = (app: Hono) => app.route('/admin', adminQuotas);

  it('apps 类型 → 403（消息含分组管理员；应用不属分组成员数据）', async () => {
    const res = await appWith(groupAdminAuth, mountQuotas).request('/admin/quotas/apps/1');
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain('分组管理员');
  });

  it('密钥登录 user 的 users 类型：自己 → 200、别人 → 404（侧栏配额数据源，仅限本人）', async () => {
    const rows = tableRows.get(usersTable) ?? [];
    tableRows.set(usersTable, [rows.find((r) => r.id === 1)!]);
    const self = await appWith({ adminRole: 'user' as const, userId: 1 }, mountQuotas).request('/admin/quotas/users/1');
    expect(self.status).toBe(200);

    tableRows.set(usersTable, [rows.find((r) => r.id === 2)!]);
    const other = await appWith({ adminRole: 'user' as const, userId: 1 }, mountQuotas).request('/admin/quotas/users/2');
    expect(other.status).toBe(404);
  });

  it('users 类型：辖组成员 → 200（概览页配额卡片数据源）', async () => {
    const rows = tableRows.get(usersTable) ?? [];
    tableRows.set(usersTable, [rows.find((r) => r.id === 1)!]);
    const res = await appWith(groupAdminAuth, mountQuotas).request('/admin/quotas/users/1');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { type: string; usage: unknown };
    expect(body.type).toBe('user');
    expect(body.usage).toBeDefined();
  });

  it('users 类型：辖外分组成员 → 404（不透露存在性）', async () => {
    const rows = tableRows.get(usersTable) ?? [];
    tableRows.set(usersTable, [rows.find((r) => r.id === 2)!]);
    const res = await appWith(groupAdminAuth, mountQuotas).request('/admin/quotas/users/2');
    expect(res.status).toBe(404);
  });

  it('users 类型：无组用户 → 404', async () => {
    const rows = tableRows.get(usersTable) ?? [];
    tableRows.set(usersTable, [rows.find((r) => r.id === 3)!]);
    const res = await appWith(groupAdminAuth, mountQuotas).request('/admin/quotas/users/3');
    expect(res.status).toBe(404);
  });

  it('辖外成员的密钥 → 404', async () => {
    tableRows.set(apiKeysTable, [apiKeyRow(12, 2)]);
    tableFilters.set(apiKeysTable, () => true);
    const rows = tableRows.get(usersTable) ?? [];
    tableRows.set(usersTable, [rows.find((r) => r.id === 2)!]);
    const res = await appWith(groupAdminAuth, mountQuotas).request('/admin/quotas/api_keys/12');
    expect(res.status).toBe(404);
  });

  it('辖组成员的密钥 → 200', async () => {
    tableRows.set(apiKeysTable, [apiKeyRow(11, 1)]);
    const rows = tableRows.get(usersTable) ?? [];
    tableRows.set(usersTable, [rows.find((r) => r.id === 1)!]);
    const res = await appWith(groupAdminAuth, mountQuotas).request('/admin/quotas/api_keys/11');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { type: string; usage: unknown };
    expect(body.type).toBe('api_key');
    expect(body.usage).toBeDefined();
  });
});

// ── H. UA 名单与限流配置（role='group_admin'）─────────────────────────────

describe('GET /admin/ua-policies 与 /admin/rate-limits 分组管理员范围校验', () => {
  const mountPolicies = (app: Hono) => {
    app.route('/admin/ua-policies', adminUaPolicies);
    app.route('/admin/rate-limits', adminRateLimits);
  };

  it.each([
    ['/admin/ua-policies'],
    ['/admin/ua-policies?targetType=global'],
    ['/admin/rate-limits?targetType=app&targetId=1'],
  ])('非「范围内密钥」查询 → 403：%s', async (path) => {
    const res = await appWith(groupAdminAuth, mountPolicies).request(path);
    expect(res.status).toBe(403);
  });

  it('辖外成员的密钥 → 404', async () => {
    tableRows.set(apiKeysTable, [apiKeyRow(12, 2)]);
    const rows = tableRows.get(usersTable) ?? [];
    tableRows.set(usersTable, [rows.find((r) => r.id === 2)!]);
    const ua = await appWith(groupAdminAuth, mountPolicies).request(
      '/admin/ua-policies?targetType=api_key&targetId=12',
    );
    expect(ua.status).toBe(404);
    const rl = await appWith(groupAdminAuth, mountPolicies).request(
      '/admin/rate-limits?targetType=api_key&targetId=12',
    );
    expect(rl.status).toBe(404);
  });

  it('辖组成员的密钥 UA 名单 → 200 返回该行数据', async () => {
    tableRows.set(uaPoliciesTable, [
      { id: 1, targetType: 'api_key', targetId: 11, mode: 'block', patterns: ['^curl'] },
    ]);
    const rows = tableRows.get(usersTable) ?? [];
    tableRows.set(usersTable, [rows.find((r) => r.id === 1)!]);
    const res = await appWith(groupAdminAuth, mountPolicies).request(
      '/admin/ua-policies?targetType=api_key&targetId=11',
    );
    expect(res.status).toBe(200);
    const { data } = (await res.json()) as { data: { mode: string }[] };
    expect(data[0].mode).toBe('block');
  });

  it('管理员 token 无参数全量列表不受限', async () => {
    const res = await appWith({ adminRole: 'admin' as const }, mountPolicies).request('/admin/ua-policies');
    expect(res.status).toBe(200);
  });
});

// ── I. admins 管理路由（超管管理分组管理员）──────────────────────────────

describe('/admin/admins 分组管理员的创建与编辑', () => {
  function superAdminApp() {
    const app = new Hono();
    app.use('*', async (_c, next) => {
      _c.set(
        'auth',
        { mode: 'admin', keyId: 0, adminRole: 'super_admin', adminUserId: 1 } as AuthContext,
      );
      await next();
    });
    app.route('/admin/admins', adminAdmins);
    return app;
  }

  beforeEach(() => {
    mockedGetAdminById.mockResolvedValue({
      id: 20,
      username: 'ga2',
      role: 'group_admin',
      status: 'active',
      groupIds: [1],
      groups: [{ id: 1, name: 'G1' }],
    } as never);
  });

  it('POST：group_admin 无 groupIds → 400', async () => {
    const res = await superAdminApp().request('/admin/admins', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'ga2', password: 'x12345678', role: 'group_admin' }),
    });
    expect(res.status).toBe(400);
    expect(mockedCreateAdmin).not.toHaveBeenCalled();
  });

  it('POST：group_admin + 空数组 → 400', async () => {
    const res = await superAdminApp().request('/admin/admins', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'ga2', role: 'group_admin', groupIds: [] }),
    });
    expect(res.status).toBe(400);
  });

  it('POST：非 group_admin 携带 groupIds → 400（防脏语义）', async () => {
    const res = await superAdminApp().request('/admin/admins', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'a2', role: 'admin', groupIds: [1] }),
    });
    expect(res.status).toBe(400);
  });

  it('POST：groupIds 非正整数数组 → 400', async () => {
    const res = await superAdminApp().request('/admin/admins', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'ga2', role: 'group_admin', groupIds: ['x'] }),
    });
    expect(res.status).toBe(400);
  });

  it('POST：group_admin + groupIds → 透传 createAdmin 并 201', async () => {
    mockedCreateAdmin.mockResolvedValue({
      record: { id: 20, username: 'ga2', role: 'group_admin', status: 'active' },
      plainPassword: 'plain',
    } as never);
    const res = await superAdminApp().request('/admin/admins', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'ga2', role: 'group_admin', groupIds: [1, 2] }),
    });
    expect(res.status).toBe(201);
    expect(mockedCreateAdmin).toHaveBeenCalledWith(
      expect.objectContaining({ role: 'group_admin', groupIds: [1, 2] }),
    );
  });

  it('POST：role 非法 → 400', async () => {
    const res = await superAdminApp().request('/admin/admins', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'x', role: 'root' }),
    });
    expect(res.status).toBe(400);
  });

  it('PATCH：把现有账号转成 group_admin 但不带 groupIds → 400', async () => {
    mockedGetAdminById.mockResolvedValue({ id: 21, role: 'admin', status: 'active' } as never);
    const res = await superAdminApp().request('/admin/admins/21', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'group_admin' }),
    });
    expect(res.status).toBe(400);
    expect(mockedUpdateAdmin).not.toHaveBeenCalled();
  });

  it('PATCH：group_admin 全量替换分组 → 透传 updateAdmin', async () => {
    const res = await superAdminApp().request('/admin/admins/20', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ groupIds: [2, 3] }),
    });
    expect(res.status).toBe(200);
    expect(mockedUpdateAdmin).toHaveBeenCalledWith(
      20,
      expect.objectContaining({ groupIds: [2, 3] }),
    );
  });

  it('PATCH：group_admin 清空分组（空数组）→ 400', async () => {
    const res = await superAdminApp().request('/admin/admins/20', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ groupIds: [] }),
    });
    expect(res.status).toBe(400);
  });

  it('PATCH：降级 group_admin→admin 不需要 groupIds（服务侧清分配）', async () => {
    const res = await superAdminApp().request('/admin/admins/20', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'admin' }),
    });
    expect(res.status).toBe(200);
    expect(mockedUpdateAdmin).toHaveBeenCalledWith(
      20,
      expect.objectContaining({ role: 'admin' }),
    );
  });

  it('PATCH：分组不存在（前置校验）→ 400 带消息且不落库', async () => {
    mockedMissingGroupIds.mockResolvedValue([99]);
    const res = await superAdminApp().request('/admin/admins/20', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ groupIds: [99] }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain('分组不存在');
    expect(mockedUpdateAdmin).not.toHaveBeenCalled();
  });

  it('POST：分组不存在 → 400 且不创建账号（防零分组孤儿账号）', async () => {
    mockedMissingGroupIds.mockResolvedValue([99]);
    const res = await superAdminApp().request('/admin/admins', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'ga3', role: 'group_admin', groupIds: [99] }),
    });
    expect(res.status).toBe(400);
    expect(mockedCreateAdmin).not.toHaveBeenCalled();
  });

  it('PATCH：非 group_admin 携带 groupIds → 400', async () => {
    mockedGetAdminById.mockResolvedValue({ id: 21, role: 'admin', status: 'active' } as never);
    const res = await superAdminApp().request('/admin/admins/21', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ groupIds: [1] }),
    });
    expect(res.status).toBe(400);
  });
});

// ── J. 分组删除清分配 ─────────────────────────────────────────────────────

describe('deleteUserGroup 事务清理分组分配', () => {
  it('删除分组时在同一事务里删掉 admin_group_assignments 相关行（防悬空引用）', async () => {
    await deleteUserGroup(1);
    expect(deletedTables).toContain(assignmentsTable);
    // user_groups 本体也在事务内被删（顺序：解绑成员 → 删分配 → 删分组）。
    expect(deletedTables.filter((t) => t !== assignmentsTable)).toContain(
      (await import('../src/db/schema.js')).userGroups,
    );
  });
});
