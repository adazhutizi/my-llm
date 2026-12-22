import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import type { AuthContext } from '../src/middleware/auth.js';
import type { UsageData } from '../src/middleware/usage-track.js';

// Shared mock DB object — vi.hoisted ensures it exists before vi.mock factories run.
// getDb() must return the SAME object so assertions can inspect call history.
const mockDb = vi.hoisted(() => ({
  insert: vi.fn(() => ({
    values: vi.fn(() => ({
      onDuplicateKeyUpdate: vi.fn(async () => ({})),
    })),
  })),
  update: vi.fn(() => ({
    set: vi.fn(() => ({
      where: vi.fn(async () => ({})),
    })),
  })),
  select: vi.fn(() => ({
    from: vi.fn(() => ({
      where: vi.fn(() => ({
        limit: vi.fn(async () => []),
      })),
    })),
  })),
}));

// Mock trackUsage (DB write) — note: only intercepts external imports,
// the middleware's internal call goes through the real function + mocked getDb.
vi.mock('../src/middleware/usage-track.js', async () => {
  const actual = await vi.importActual<typeof import('../src/middleware/usage-track.js')>(
    '../src/middleware/usage-track.js'
  );
  return {
    ...actual,
    trackUsage: vi.fn(async () => {}),
  };
});

// Mock DB-dependent quota functions
vi.mock('../src/services/quota.js', async () => {
  const actual = await vi.importActual<typeof import('../src/services/quota.js')>(
    '../src/services/quota.js'
  );
  return {
    ...actual,
    // checkQuota is what usage-track's checkAndDisableIfQuotaExceeded actually
    // calls (cross-module import → vi.mock applies). Mocking sumTokensUsed /
    // getRateLimitConfig instead does NOT work: the real checkQuota calls them
    // via its own intra-module binding, which ignores the mocked exports, so
    // the disable branch never fired (getRateLimitConfig hit the mocked empty
    // DB and returned null → over:false unconditionally).
    checkQuota: vi.fn(async () => ({ over: false })),
    sumTokensUsed: vi.fn(async () => 0),
    getRateLimitConfig: vi.fn(async () => null),
  };
});

// Capture cache increments — the per-key model bucket key shape is part of
// this feature's contract (must match quota-check's getCachedUsage key).
vi.mock('../src/services/quota-cache.js', async () => {
  const actual = await vi.importActual<typeof import('../src/services/quota-cache.js')>(
    '../src/services/quota-cache.js'
  );
  return {
    ...actual,
    incrementQuotaCache: vi.fn(async () => {}),
  };
});

// Mock getDb — needs insert (trackUsage), update (disableTarget), select (getRateLimitConfig)
vi.mock('../src/db/index.js', () => ({
  getDb: vi.fn(() => mockDb),
}));

// Mock logger to avoid initialization requirement
vi.mock('../src/utils/logger.js', () => ({
  getLogger: vi.fn(() => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: vi.fn(),
  })),
  createLogger: vi.fn(),
}));

import { usageTrackMiddleware, trackUsageAndEnforceQuota } from '../src/middleware/usage-track.js';
import { checkQuota } from '../src/services/quota.js';
import { incrementQuotaCache } from '../src/services/quota-cache.js';

beforeEach(() => {
  vi.clearAllMocks();
});

function makeApp(auth: AuthContext, usage: UsageData) {
  const app = new Hono();
  app.use('*', (c, next) => {
    c.set('auth', auth);
    c.set('usage', usage);
    return next();
  });
  app.use('*', usageTrackMiddleware);
  app.post('/test', (c) => c.json({ ok: true }));
  return app;
}

describe('usageTrackMiddleware - quota auto-disable', () => {
  it('does not disable when usage is within limits', async () => {
    vi.mocked(checkQuota).mockResolvedValue({ over: false });

    const auth: AuthContext = { mode: 'user', keyId: 1, userId: 10 };
    const usage: UsageData = {
      model: 'gpt-4',
      provider: 'openai',
      promptTokens: 100,
      completionTokens: 200,
      isError: false,
    };

    const app = makeApp(auth, usage);
    await app.request('/test', { method: 'POST' });

    // DB update should NOT have been called (no disable)
    expect(mockDb.update).not.toHaveBeenCalled();
  });

  it('disables api_key when daily quota exceeded after response', async () => {
    // checkQuota reports the target is over its daily limit → the middleware
    // should call setTargetStatus, which writes via the mocked db.update.
    vi.mocked(checkQuota).mockResolvedValue({
      over: true,
      reason: 'daily token quota exceeded (used: 1200, limit: 1000)',
    });

    const auth: AuthContext = { mode: 'user', keyId: 1, userId: 10 };
    const usage: UsageData = {
      model: 'gpt-4',
      provider: 'openai',
      promptTokens: 100,
      completionTokens: 200,
      isError: false,
    };

    const app = makeApp(auth, usage);
    await app.request('/test', { method: 'POST' });

    // DB update should have been called (disable triggered)
    expect(mockDb.update).toHaveBeenCalled();
  });

  it('increments the per-model cache bucket alongside the total buckets', async () => {
    vi.mocked(checkQuota).mockResolvedValue({ over: false });

    const auth: AuthContext = { mode: 'user', keyId: 1, userId: 10 };
    const usage: UsageData = {
      model: 'gpt-4o',
      provider: 'openai',
      promptTokens: 100,
      completionTokens: 200,
      cacheReadTokens: 50,
      isError: false,
    };

    const app = makeApp(auth, usage);
    await app.request('/test', { method: 'POST' });

    // Unconditional per-model increment (no-op in Redis when the precheck
    // never seeded the bucket); total = 100 + 200 + 50 = 350.
    expect(incrementQuotaCache).toHaveBeenCalledWith('quota:api_key:1:model:gpt-4o', 350);
    expect(incrementQuotaCache).toHaveBeenCalledWith('quota:api_key:1', 350);
    expect(incrementQuotaCache).toHaveBeenCalledWith('quota:user:10', 350);
  });

  it('disables only the first target even when all checks run in parallel and all are over', async () => {
    // Checks are parallelised (Promise.all) for post-response latency; the
    // disable decision still walks results in app → user → api_key order, so
    // exactly one status write happens.
    vi.mocked(checkQuota).mockResolvedValue({
      over: true,
      reason: 'daily token quota exceeded',
    });

    const auth: AuthContext = { mode: 'app', keyId: 3, appId: 1, userId: 2 };
    const usage: UsageData = {
      model: 'gpt-4o',
      provider: 'openai',
      promptTokens: 100,
      completionTokens: 200,
      isError: false,
    };

    const app = makeApp(auth, usage);
    await app.request('/test', { method: 'POST' });

    expect(vi.mocked(checkQuota)).toHaveBeenCalledTimes(3); // all targets checked in parallel
    expect(mockDb.update).toHaveBeenCalledTimes(1); // but only one disable
  });
});

describe('trackUsageAndEnforceQuota - streaming paths', () => {
  // 流式 handler 在流结束回调里直接调 trackUsageAndEnforceQuota(usage 刻意不设,
  // usageTrackMiddleware 早已跳过)。钉死:流式路径的记账必须同样触发缓存递增 +
  // 超限自动禁用——此前流式只调裸 trackUsage,quota_exceeded 状态永远写不上,
  // dedicated 流式(dedicated 又跳过 quotaCheckMiddleware)在配额 150% 时仍持续放行。
  function makeStreamingContext(auth: AuthContext) {
    return {
      get: (key: string) => (key === 'auth' ? auth : undefined),
      set: vi.fn(),
    } as unknown as Parameters<typeof trackUsageAndEnforceQuota>[0];
  }

  it('disables the target when quota is exceeded (stream-end callback)', async () => {
    vi.mocked(checkQuota).mockResolvedValue({
      over: true,
      reason: 'daily token quota exceeded (used: 1500, limit: 1000)',
    });

    const auth: AuthContext = { mode: 'dedicated', keyId: 7 };
    const usage: UsageData = {
      model: 'gpt-4o',
      provider: 'example',
      promptTokens: 100,
      completionTokens: 200,
      isError: false,
    };

    await trackUsageAndEnforceQuota(makeStreamingContext(auth), usage);

    expect(mockDb.update).toHaveBeenCalled(); // setTargetStatus → disable
    expect(vi.mocked(incrementQuotaCache)).toHaveBeenCalledWith('quota:api_key:7', 300);
  });

  it('persists imageCount into the usage bucket (per-image billing source)', async () => {
    // 生图张数进 usage_records(按张计费的用量来源);未设置时记 0,
    // 且不影响 totalTokens / 配额递增(图片无 token)。
    vi.mocked(checkQuota).mockResolvedValue({ over: false });

    const auth: AuthContext = { mode: 'dedicated', keyId: 7 };
    const usage: UsageData = {
      model: 'dall-e-3',
      provider: 'example',
      promptTokens: 0,
      completionTokens: 0,
      imageCount: 4,
      isError: false,
    };

    await trackUsageAndEnforceQuota(makeStreamingContext(auth), usage);

    // trackUsage 真跑(见上文 mock 说明),insert 的 values 可从 mock results 取回。
    const values = (mockDb.insert.mock.results[0].value as { values: ReturnType<typeof vi.fn> })
      .values.mock.calls[0][0] as Record<string, unknown>;
    expect(values.imageCount).toBe(4);
    expect(values.totalTokens).toBe(0); // 张数不进 token 口径
    expect(vi.mocked(incrementQuotaCache)).toHaveBeenCalledWith('quota:api_key:7', 0);
  });

  it('isolation: cache increment failure must not break the disable check, and neither throws', async () => {
    // enforce 是流式回调里 persistRequestLog 之前的兄弟语句:任何一步抛错都会让
    // 请求日志被跳过。cache increment 与 disable check 各自兜底,只有 trackUsage
    // 的错误允许传播(与旧中间件行为一致)。
    vi.mocked(incrementQuotaCache).mockRejectedValueOnce(new Error('redis down'));
    vi.mocked(checkQuota).mockResolvedValue({ over: false });

    const auth: AuthContext = { mode: 'dedicated', keyId: 7 };
    const usage: UsageData = {
      model: 'gpt-4o',
      provider: 'example',
      promptTokens: 1,
      completionTokens: 1,
      isError: false,
    };

    await expect(
      trackUsageAndEnforceQuota(makeStreamingContext(auth), usage),
    ).resolves.toBeUndefined();
    expect(vi.mocked(checkQuota)).toHaveBeenCalled(); // increment 失败仍执行禁用检查

    vi.mocked(checkQuota).mockRejectedValueOnce(new Error('db down'));
    await expect(
      trackUsageAndEnforceQuota(makeStreamingContext(auth), usage),
    ).resolves.toBeUndefined(); // disable check 失败也不抛
  });
});
