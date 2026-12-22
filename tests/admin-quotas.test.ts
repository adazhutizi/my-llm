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
    getRateLimitConfig: vi.fn(async () => null),
    getUsageByModelForKey: vi.fn(async () => []),
    // diagnoseQuotaWindows 必须单独 mock：真实现（...actual spread 进来的）
    // 内部经模块内绑定调用 getRateLimitConfig/sumTokensUsed，vi.mock 的导出
    // 替换对它无效（同文件头注释的 checkQuota 坑）——restore 的 409 分支
    // 测的就是「诊断结果 → 拒绝」，诊断口径本身在 quota.test.ts 覆盖。
    diagnoseQuotaWindows: vi.fn(async () => []),
  };
});

import { adminQuotas } from '../src/routes/admin/quotas.js';
import { sumTokensUsed, getRateLimitConfig, getUsageByModelForKey, diagnoseQuotaWindows } from '../src/services/quota.js';

beforeEach(() => {
  vi.clearAllMocks();
});

function makeApp() {
  const app = new Hono();
  // Simulate admin auth
  app.use('*', (c, next) => {
    c.set('auth', { mode: 'admin', keyId: 1 } as AuthContext);
    return next();
  });
  app.route('/admin', adminQuotas);
  return app;
}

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
