import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import type { AuthContext } from '../src/middleware/auth.js';

// Mock DB
const mockDb = {
  select: vi.fn(),
  update: vi.fn(),
};

vi.mock('../src/db/index.js', () => ({
  getDb: vi.fn(() => mockDb),
}));

// Mock quota functions
vi.mock('../src/services/quota.js', async () => {
  const actual = await vi.importActual<typeof import('../src/services/quota.js')>(
    '../src/services/quota.js'
  );
  return {
    ...actual,
    sumTokensUsed: vi.fn(async () => 0),
    sumTokensUsedByTarget: vi.fn(async () => new Map()),
    getRateLimitConfig: vi.fn(async () => null),
    getUsageByModelForKey: vi.fn(async () => []),
    // diagnoseQuotaWindows 必须单独 mock：真实现（...actual spread 进来的）
    // 内部经模块内绑定调用 getRateLimitConfig/sumTokensUsed，vi.mock 的导出
    // 替换对它无效（同文件头注释的 checkQuota 坑）——restore 的 409 分支
    // 测的就是「诊断结果 → 拒绝」，诊断口径本身在 quota.test.ts 覆盖。
    diagnoseQuotaWindows: vi.fn(async () => []),
  };
});

// Mock quota-boost：纯函数（normalizeBoostWindow/boostStatus）保留真实现
//（校验矩阵才有意义），Redis CRUD mock 掉。
vi.mock('../src/services/quota-boost.js', async () => {
  const actual = await vi.importActual<typeof import('../src/services/quota-boost.js')>(
    '../src/services/quota-boost.js'
  );
  return {
    ...actual,
    getQuotaBoost: vi.fn(async () => null),
    setQuotaBoost: vi.fn(async () => {}),
    clearQuotaBoost: vi.fn(async () => true),
  };
});

import { adminQuotas } from '../src/routes/admin/quotas.js';
import { sumTokensUsed, sumTokensUsedByTarget, getRateLimitConfig, getUsageByModelForKey, diagnoseQuotaWindows } from '../src/services/quota.js';
import { setQuotaBoost, clearQuotaBoost, getQuotaBoost } from '../src/services/quota-boost.js';

beforeEach(() => {
  vi.clearAllMocks();
});

function makeApp(authOverride?: Partial<AuthContext>) {
  const app = new Hono();
  // Simulate admin auth
  app.use('*', (c, next) => {
    c.set('auth', { mode: 'admin', keyId: 1, ...authOverride } as AuthContext);
    return next();
  });
  app.route('/admin', adminQuotas);
  return app;
}

// ── GET /admin/quotas/overview（批量配额概览，2026-12）──────────────────────
// 概览页配额卡片的批量数据源。db.select 按端点内调用顺序分派：
// admin 视角 = rate_limits → users → api_keys → apps；
// group_admin 视角 = rate_limits → members(users.id) → users → api_keys（apps 不查）。
function selectChain(rows: unknown[]) {
  return {
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue(rows),
    }),
  };
}

describe('GET /admin/quotas/overview', () => {
  it('returns all limited entities with batched usage for admin', async () => {
    // rate_limits：user 8（李锦良）、api_key 5、app 2 各一行 + 一行 global
    //（target_id NULL，无实体卡片，必须跳过）+ 一行悬空 user 999（实体已删，
    // 身份查不到 → 不返回，悬空行无害留存）。
    mockDb.select
      .mockReturnValueOnce(selectChain([
        { targetType: 'user', targetId: 8, dailyTokens: 800000000, monthlyTokens: 5000000000 },
        { targetType: 'api_key', targetId: 5, dailyTokens: 10000, monthlyTokens: null },
        { targetType: 'app', targetId: 2, dailyTokens: null, monthlyTokens: 100000 },
        { targetType: 'global', targetId: null, dailyTokens: 1, monthlyTokens: 2 },
        { targetType: 'user', targetId: 999, dailyTokens: 5, monthlyTokens: 6 },
      ]))
      .mockReturnValueOnce(selectChain([
        { id: 8, username: '李锦良', groupId: 3 },
      ]))
      .mockReturnValueOnce(selectChain([
        { id: 5, name: 'k1' },
      ]))
      .mockReturnValueOnce(selectChain([
        { id: 2, name: 'app1' },
      ]));

    vi.mocked(sumTokensUsedByTarget).mockImplementation(async (type) => {
      if (type === 'user') return new Map([[8, { today: 10, month: 200, lastMonth: 50 }]]);
      if (type === 'api_key') return new Map([[5, { today: 1, month: 2, lastMonth: 3 }]]);
      return new Map(); // app 无用量 → 全 0 回退
    });

    const app = makeApp();
    const res = await app.request('/admin/quotas/overview');

    // 两段字面量路由命中（若被 /quotas/:type/:id 捕获会变成 400 invalid_type
    // 或 400 invalid_id——字面量注册在前是本端点成立的前提）。
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.data.users).toHaveLength(1);
    expect(body.data.users[0]).toEqual({
      id: 8,
      name: '李锦良',
      groupId: 3,
      limits: { dailyTokens: 800000000, monthlyTokens: 5000000000 },
      usage: { today: 10, month: 200, lastMonth: 50 },
    });
    expect(body.data.apiKeys).toEqual([
      { id: 5, name: 'k1', limits: { dailyTokens: 10000, monthlyTokens: null }, usage: { today: 1, month: 2, lastMonth: 3 } },
    ]);
    // app 无用量记录 → usage 全 0（而非缺字段）
    expect(body.data.apps).toEqual([
      { id: 2, name: 'app1', limits: { dailyTokens: null, monthlyTokens: 100000 }, usage: { today: 0, month: 0, lastMonth: 0 } },
    ]);
    // 批量聚合三类型各一次（替代逐实体 × 3 窗口）
    expect(sumTokensUsedByTarget).toHaveBeenCalledTimes(3);
  });

  it('returns 403 for key-login user role (prefix allowlist would otherwise pass GET)', async () => {
    const app = makeApp({ adminRole: 'user' } as Partial<AuthContext>);
    const res = await app.request('/admin/quotas/overview');

    expect(res.status).toBe(403);
    expect(mockDb.select).not.toHaveBeenCalled();
  });

  it('scopes group_admin to group members: users by group, api_keys by member owner, apps empty', async () => {
    // 调用顺序：rate_limits → members（api_key 归属过滤的成员 id 集）→
    // users 身份 → api_keys 身份；apps 不发查询。
    mockDb.select
      .mockReturnValueOnce(selectChain([
        { targetType: 'user', targetId: 8, dailyTokens: 100, monthlyTokens: null },
        { targetType: 'user', targetId: 9, dailyTokens: 100, monthlyTokens: null },
        { targetType: 'api_key', targetId: 5, dailyTokens: 100, monthlyTokens: null },
        { targetType: 'app', targetId: 2, dailyTokens: 100, monthlyTokens: null },
      ]))
      .mockReturnValueOnce(selectChain([{ id: 8 }])) // 成员 = 组 3 内的 user 8
      .mockReturnValueOnce(selectChain([
        { id: 8, username: '李锦良', groupId: 3 },
        // user 9 不在辖组——真实查询的 WHERE groupId IN (...) 会排除它，
        // 这里直接不返回，模拟过滤后的结果集
      ]))
      .mockReturnValueOnce(selectChain([
        { id: 5, name: 'k1' },
      ]));

    vi.mocked(sumTokensUsedByTarget).mockResolvedValue(new Map());

    const app = makeApp({ adminRole: 'group_admin', adminGroupIds: [3] } as Partial<AuthContext>);
    const res = await app.request('/admin/quotas/overview');

    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.data.users).toHaveLength(1);
    expect(body.data.users[0].id).toBe(8);
    expect(body.data.apiKeys).toHaveLength(1);
    expect(body.data.apiKeys[0].id).toBe(5);
    // 应用不属分组成员数据 → 恒空（且未发起 apps 查询）
    expect(body.data.apps).toEqual([]);
    expect(mockDb.select).toHaveBeenCalledTimes(4);
  });

  it('returns empty api_keys for group_admin with no assigned groups (no dangling inArray)', async () => {
    mockDb.select
      .mockReturnValueOnce(selectChain([
        { targetType: 'api_key', targetId: 5, dailyTokens: 100, monthlyTokens: null },
      ]))
      // members 不查（空辖组短路）；users 无配额行不发查询；
      // api_keys 短路空数组（memberIds=[] → 恒空），也不发查询
      ;
    vi.mocked(sumTokensUsedByTarget).mockResolvedValue(new Map());

    const app = makeApp({ adminRole: 'group_admin', adminGroupIds: [] } as Partial<AuthContext>);
    const res = await app.request('/admin/quotas/overview');

    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.data.apiKeys).toEqual([]);
    expect(body.data.users).toEqual([]);
    expect(body.data.apps).toEqual([]);
    expect(mockDb.select).toHaveBeenCalledTimes(1);
  });
});

// ── 临时额度端点（POST/DELETE /admin/quotas/:type/:id/temp-limit，2026-12）──
describe('temp-limit endpoints', () => {
  function targetRow() {
    return {
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn(async () => [{ id: 8, status: 'active', username: '李锦良' }]),
        }),
      }),
    };
  }

  it('POST rejects when neither daily nor monthly token limit is provided', async () => {
    const app = makeApp();
    const res = await app.request('/admin/quotas/users/8/temp-limit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expiresAt: '2099-01-01' }),
    });
    expect(res.status).toBe(400);
  });

  it('POST rejects malformed or past expiry (real normalizeBoostWindow)', async () => {
    const app = makeApp();
    const malformed = await app.request('/admin/quotas/users/8/temp-limit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dailyTokens: 100, expiresAt: '01-01-2099' }),
    });
    expect(malformed.status).toBe(400);

    const past = await app.request('/admin/quotas/users/8/temp-limit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dailyTokens: 100, expiresAt: '2020-01-01' }),
    });
    expect(past.status).toBe(400);
    expect(setQuotaBoost).not.toHaveBeenCalled();
  });

  it('POST rejects invalid token values and unknown targets', async () => {
    const app = makeApp();
    const badValue = await app.request('/admin/quotas/users/8/temp-limit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dailyTokens: -5, expiresAt: '2099-01-01' }),
    });
    expect(badValue.status).toBe(400);

    mockDb.select.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn(async () => []), // 目标不存在
        }),
      }),
    });
    const notFound = await app.request('/admin/quotas/users/999/temp-limit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dailyTokens: 100, expiresAt: '2099-01-01' }),
    });
    expect(notFound.status).toBe(404);
  });

  it('POST writes a boost normalised to Beijing natural-day boundaries', async () => {
    mockDb.select.mockReturnValue(targetRow());
    const app = makeApp();
    const res = await app.request('/admin/quotas/users/8/temp-limit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // 开始日期已过 → 归一 null=立即；截止 2099-01-01 → 当日 24:00（北京）
      body: JSON.stringify({ dailyTokens: 500_000_000, startAt: '2020-01-01', expiresAt: '2099-01-01', note: '  冲量  ' }),
    });

    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.success).toBe(true);
    expect(body.tempLimit.status).toBe('active');
    expect(vi.mocked(setQuotaBoost).mock.calls[0][0]).toBe('user');
    expect(vi.mocked(setQuotaBoost).mock.calls[0][1]).toBe(8);
    const cfg = vi.mocked(setQuotaBoost).mock.calls[0][2];
    expect(cfg.dailyTokens).toBe(500_000_000);
    expect(cfg.monthlyTokens).toBeNull();
    expect(cfg.startAt).toBeNull(); // 过去的开始日期 → 立即生效
    expect(cfg.expiresAt).toBe('2099-01-01T16:00:00.000Z'); // 北京当日 24:00
    expect(cfg.note).toBe('冲量'); // trim
  });

  it('POST keeps a future start date as scheduled', async () => {
    mockDb.select.mockReturnValue(targetRow());
    const app = makeApp();
    const res = await app.request('/admin/quotas/users/8/temp-limit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ monthlyTokens: 1_000_000_000, startAt: '2099-01-01', expiresAt: '2099-01-02' }),
    });

    expect(res.status).toBe(200);
    const cfg = vi.mocked(setQuotaBoost).mock.calls[0][2];
    expect(cfg.startAt).toBe('2098-12-31T16:00:00.000Z'); // 北京 2099-01-01 00:00
    expect(body_status(res)).resolves.toBe('scheduled');
  });

  it('DELETE clears the boost (idempotent success)', async () => {
    mockDb.select.mockReturnValue(targetRow());
    const app = makeApp();
    const res = await app.request('/admin/quotas/users/8/temp-limit', { method: 'DELETE' });

    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.success).toBe(true);
    expect(clearQuotaBoost).toHaveBeenCalledWith('user', 8);
  });

  it('GET /quotas/:type/:id returns baseLimits (fixed) alongside merged limits', async () => {
    // 调用顺序：①目标存在性点查 ②rate_limits baseRow（直查表原值）
    mockDb.select
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn(async () => [{ id: 8, status: 'active', username: '李锦良' }]),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn(async () => [{ dailyTokens: 200_000_000, monthlyTokens: 3_000_000_000 }]),
          }),
        }),
      });
    // getRateLimitConfig 返回合并值（effective），getQuotaBoost 返回生效中的临时额度
    vi.mocked(getRateLimitConfig).mockResolvedValue({
      id: 1, targetType: 'user', targetId: 8, rpm: 60, qps: 10,
      dailyTokens: 500_000_000, monthlyTokens: 3_000_000_000,
    });
    vi.mocked(sumTokensUsed).mockResolvedValue(0);
    vi.mocked(getUsageByModelForKey).mockResolvedValue([]);
    vi.mocked(getQuotaBoost).mockResolvedValue({
      dailyTokens: 500_000_000, monthlyTokens: null,
      startAt: null, expiresAt: '2099-01-01T16:00:00.000Z',
      note: null, createdAt: '2026-12-23T10:00:00.000Z',
    });

    const app = makeApp();
    const res = await app.request('/admin/quotas/users/8');

    expect(res.status).toBe(200);
    const body = await res.json() as any;
    // limits = effective（含临时值）；baseLimits = rate_limits 表原值（列表页口径）
    expect(body.limits.dailyTokens).toBe(500_000_000);
    expect(body.baseLimits).toEqual({ dailyTokens: 200_000_000, monthlyTokens: 3_000_000_000 });
  });

  it('GET /quotas/:type/:id exposes tempLimit alongside merged limits', async () => {
    vi.mocked(getRateLimitConfig).mockResolvedValue({
      id: 1, targetType: 'user', targetId: 8, rpm: 60, qps: 10,
      dailyTokens: 500_000_000, monthlyTokens: null, // 已合并的 effective 值
    });
    vi.mocked(sumTokensUsed).mockResolvedValue(0);
    vi.mocked(getUsageByModelForKey).mockResolvedValue([]);
    vi.mocked(getQuotaBoost).mockResolvedValue({
      dailyTokens: 500_000_000, monthlyTokens: null,
      startAt: null, expiresAt: '2099-01-01T16:00:00.000Z',
      note: '冲量', createdAt: '2026-12-23T10:00:00.000Z',
    });
    mockDb.select.mockReturnValue(targetRow());

    const app = makeApp();
    const res = await app.request('/admin/quotas/users/8');

    expect(res.status).toBe(200);
    const body = await res.json() as any;
    // limits = effective（已合并临时值），tempLimit = 原始临时配置 + 状态
    expect(body.limits.dailyTokens).toBe(500_000_000);
    expect(body.tempLimit.status).toBe('active');
    expect(body.tempLimit.note).toBe('冲量');
    expect(body.tempLimit.expiresAt).toBe('2099-01-01T16:00:00.000Z');
  });

  // 小 helper：异步读响应里的 tempLimit.status
  async function body_status(res: Response): Promise<string> {
    const b = await res.json() as any;
    return b.tempLimit.status;
  }
});

describe('POST /admin/:type/:id/restore', () => {
  it('returns 404 when target not found', async () => {
    mockDb.select.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn(async () => []),
        }),
      }),
    });

    const app = makeApp();
    const res = await app.request('/admin/api_keys/999/restore', { method: 'POST' });

    expect(res.status).toBe(404);
  });

  it('returns 400 when target is not quota_exceeded', async () => {
    mockDb.select.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn(async () => [{ id: 1, status: 'active', name: 'test-key' }]),
        }),
      }),
    });

    const app = makeApp();
    const res = await app.request('/admin/api_keys/1/restore', { method: 'POST' });

    expect(res.status).toBe(400);
    const body = await res.json() as any;
    expect(body.error).toBe('not_quota_exceeded');
  });

  it('restores quota_exceeded target to active', async () => {
    mockDb.select.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn(async () => [{ id: 1, status: 'quota_exceeded', name: 'test-key' }]),
        }),
      }),
    });
    mockDb.update.mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn(async () => ({})),
      }),
    });

    const app = makeApp();
    const res = await app.request('/admin/api_keys/1/restore', { method: 'POST' });

    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.success).toBe(true);
    expect(mockDb.update).toHaveBeenCalled();
  });

  // ── 解封前诊断收口（2026-12「解了又封」）：窗口仍超限时 409 拒绝 ─────────

  it('returns 409 with window diagnosis when a quota window is still exceeded', async () => {
    mockDb.select.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn(async () => [{ id: 13, status: 'quota_exceeded', username: '张永清' }]),
        }),
      }),
    });
    // 月配额 1000、已用 1500 → 诊断非空，解封注定无效（「解了又封」）。
    // resetsAt 传 UTC（2026-12-31T16:00Z = 北京 2027-01-01 00:00）——断言
    // 锚定 +8 换算后的北京壁钟，钉死 formatBeijing 不把 UTC 时刻当北京。
    vi.mocked(diagnoseQuotaWindows).mockResolvedValue([
      { window: 'monthly', used: 1500, limit: 1000, resetsAt: '2026-12-31T16:00:00.000Z' },
    ]);

    const app = makeApp();
    const res = await app.request('/admin/users/13/restore', { method: 'POST' });

    expect(res.status).toBe(409);
    const body = await res.json() as any;
    expect(body.code).toBe('quota_still_exceeded');
    expect(body.error).toContain('月配额');
    expect(body.error).toContain('调高限额');
    expect(body.error).toContain('2027-01-01 00:00（北京）');
    expect(body.windows).toHaveLength(1);
    expect(body.windows[0].window).toBe('monthly');
    expect(body.windows[0].used).toBe(1500);
    expect(body.windows[0].limit).toBe(1000);
    // 状态未被改动
    expect(mockDb.update).not.toHaveBeenCalled();
  });

  it('restores normally when windows are no longer exceeded (limit raised / day rolled)', async () => {
    mockDb.select.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn(async () => [{ id: 13, status: 'quota_exceeded', username: '张永清' }]),
        }),
      }),
    });
    mockDb.update.mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn(async () => ({})),
      }),
    });
    // 诊断为空（管理员已调高限额 / 日窗口已滚过）→ 照旧解封
    vi.mocked(diagnoseQuotaWindows).mockResolvedValue([]);

    const app = makeApp();
    const res = await app.request('/admin/users/13/restore', { method: 'POST' });

    expect(res.status).toBe(200);
    expect(mockDb.update).toHaveBeenCalled();
  });
});

describe('GET /admin/quotas/:type/:id', () => {
  it('returns quota status for a target', async () => {
    vi.mocked(getRateLimitConfig).mockResolvedValue({
      id: 1,
      targetType: 'api_key',
      targetId: 1,
      rpm: 60,
      qps: 10,
      dailyTokens: 10000,
      monthlyTokens: 100000,
    });
    vi.mocked(sumTokensUsed)
      .mockResolvedValueOnce(3000)   // daily
      .mockResolvedValueOnce(25000)  // monthly
      .mockResolvedValueOnce(18000); // lastMonth
    vi.mocked(getUsageByModelForKey).mockResolvedValue([
      { model: 'gpt-4o', todayTokens: 2000, monthTokens: 15000 },
    ]);

    // Mock the status lookup
    mockDb.select.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn(async () => [{ id: 1, status: 'active', name: 'test-key' }]),
        }),
      }),
    });

    const app = makeApp();
    const res = await app.request('/admin/quotas/api_keys/1');

    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.limits.dailyTokens).toBe(10000);
    expect(body.limits.monthlyTokens).toBe(100000);
    expect(body.usage.today.tokens).toBe(3000);
    expect(body.usage.today.percentage).toBe(30);
    expect(body.usage.month.tokens).toBe(25000);
    expect(body.usage.month.percentage).toBe(25);
    expect(body.usage.lastMonth.tokens).toBe(18000);
    // api_key targets additionally expose the per-model policy usage section
    expect(body.modelPolicy).toBeNull();
    expect(body.models).toEqual([
      { model: 'gpt-4o', limits: { dailyTokens: null, monthlyTokens: null }, todayTokens: 2000, monthTokens: 15000 },
    ]);
    // 未超限 → 空 exceededWindows
    expect(body.exceededWindows).toEqual([]);
  });

  it('includes exceededWindows when monthly usage is over the limit', async () => {
    vi.mocked(getRateLimitConfig).mockResolvedValue({
      id: 1,
      targetType: 'api_key',
      targetId: 1,
      rpm: 60,
      qps: 10,
      dailyTokens: 10000,
      monthlyTokens: 100000,
    });
    vi.mocked(sumTokensUsed)
      .mockResolvedValueOnce(3000)    // daily（未超）
      .mockResolvedValueOnce(120000)  // monthly（超限）
      .mockResolvedValueOnce(18000);  // lastMonth
    vi.mocked(getUsageByModelForKey).mockResolvedValue([]);

    mockDb.select.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn(async () => [{ id: 1, status: 'quota_exceeded', name: 'test-key' }]),
        }),
      }),
    });

    const app = makeApp();
    const res = await app.request('/admin/quotas/api_keys/1');

    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.exceededWindows).toHaveLength(1);
    expect(body.exceededWindows[0].window).toBe('monthly');
    expect(body.exceededWindows[0].used).toBe(120000);
    expect(body.exceededWindows[0].limit).toBe(100000);
    expect(typeof body.exceededWindows[0].resetsAt).toBe('string');
  });
});
