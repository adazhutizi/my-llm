import { describe, it, expect, vi, beforeEach } from 'vitest';

// vi.mock 工厂在 import 阶段执行——引用的变量须经 vi.hoisted 提升，避免 TDZ。
const { mockRedis, invalidateSpy, cacheMock } = vi.hoisted(() => ({
  mockRedis: { get: vi.fn(), set: vi.fn(), del: vi.fn() },
  invalidateSpy: vi.fn(),
  cacheMock: {
    getRateLimitConfigCache: vi.fn(),
    setRateLimitConfigCache: vi.fn(),
    rateLimitConfigCacheKey: (type: string, id: number | null) => `ratelimit:cfg:${type}:${id ?? 'global'}`,
  },
}));

vi.mock('../src/redis/index.js', () => ({ getRedis: () => mockRedis }));
vi.mock('../src/config/index.js', () => ({
  getConfig: () => ({ redis: { keyPrefix: 'llmgw:' } }),
}));
// 懒初始化 logger 坑：畸形数据分支调 createLogger——未 mock 会因 getConfig 未初始化抛错
vi.mock('../src/utils/logger.js', () => ({
  createLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn() }),
}));
vi.mock('../src/services/quota-cache.js', () => ({
  ...cacheMock,
  invalidateRateLimitConfig: invalidateSpy,
}));
// getRateLimitConfig 注入组用：quota.ts 经 getDb 查 rate_limits
const { mockDb } = vi.hoisted(() => ({
  mockDb: { select: vi.fn() },
}));
vi.mock('../src/db/index.js', () => ({ getDb: () => mockDb }));

import {
  beijingDayStart,
  beijingDayEnd,
  normalizeBoostWindow,
  isBoostActive,
  boostStatus,
  applyBoostToRow,
  getQuotaBoost,
  setQuotaBoost,
  clearQuotaBoost,
} from '../src/services/quota-boost.js';
import { getRateLimitConfig } from '../src/services/quota.js';
import type { QuotaBoostConfig } from '../src/services/quota-boost.js';

// 固定时基：北京 2026-12-23 18:00（UTC 10:00）——「今天」的自然天边界为
// 12-22T16:00Z ~ 12-23T16:00Z。
const NOW = new Date('2026-12-23T10:00:00Z');

function makeBoost(over: Partial<QuotaBoostConfig> = {}): QuotaBoostConfig {
  return {
    dailyTokens: 500_000_000,
    monthlyTokens: null,
    startAt: null,
    expiresAt: '2026-12-25T16:00:00.000Z', // 北京 12-25 24:00
    note: null,
    createdAt: '2026-12-23T10:00:00.000Z',
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

// ── 北京自然天边界 ───────────────────────────────────────────────────────────

describe('beijingDayStart / beijingDayEnd', () => {
  it('converts a Beijing calendar date to UTC day boundaries', () => {
    expect(beijingDayStart('2026-12-23')?.toISOString()).toBe('2026-12-22T16:00:00.000Z');
    expect(beijingDayEnd('2026-12-23')?.toISOString()).toBe('2026-12-23T16:00:00.000Z');
    // 跨年：北京 2027-01-01 00:00 = UTC 2026-12-31 16:00
    expect(beijingDayStart('2027-01-01')?.toISOString()).toBe('2026-12-31T16:00:00.000Z');
  });

  it('returns null on malformed input', () => {
    expect(beijingDayStart('2026-12')).toBeNull();
    expect(beijingDayStart('2026-13-01')).toBeNull();
    expect(beijingDayEnd('not-a-date')).toBeNull();
  });
});

// ── 窗口归一/校验 ────────────────────────────────────────────────────────────

describe('normalizeBoostWindow', () => {
  it('rejects an already-past expiry', () => {
    const r = normalizeBoostWindow(null, '2026-12-22', NOW);
    expect(r.ok).toBe(false);
  });

  it('rejects malformed dates', () => {
    expect(normalizeBoostWindow(null, '12-25', NOW).ok).toBe(false);
    expect(normalizeBoostWindow('12-20', '2026-12-25', NOW).ok).toBe(false);
  });

  it('rejects start not before end', () => {
    // start 日期 == expiresAt 日期是合法的（end 是当日 24:00 = 次日 00:00，
    // 恰好覆盖该自然日全天）；start 日期 >= end 次日才非法
    expect(normalizeBoostWindow('2026-12-25', '2026-12-25', NOW).ok).toBe(true);
    expect(normalizeBoostWindow('2026-12-26', '2026-12-25', NOW).ok).toBe(false);
    expect(normalizeBoostWindow('2026-12-28', '2026-12-25', NOW).ok).toBe(false);
  });

  it('normalises a past/today start to immediate (null)', () => {
    // 今天（北京）00:00 已过 → null=立即；防「选了今天再填其他字段几分钟后被拒」
    const r = normalizeBoostWindow('2026-12-23', '2026-12-25', NOW);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.start).toBeNull();
  });

  it('keeps a future start as Beijing midnight (scheduled boost)', () => {
    const r = normalizeBoostWindow('2026-12-25', '2026-12-27', NOW);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.start?.toISOString()).toBe('2026-12-24T16:00:00.000Z');
    if (r.ok) expect(r.end?.toISOString()).toBe('2026-12-27T16:00:00.000Z'); // 27 号 24:00
  });
});

// ── 生效判定 ────────────────────────────────────────────────────────────────

describe('isBoostActive / boostStatus', () => {
  it('active inside the window (no start = since creation)', () => {
    expect(isBoostActive(makeBoost(), NOW)).toBe(true);
    expect(boostStatus(makeBoost(), NOW)).toBe('active');
  });

  it('scheduled before a future start (with 1s start tolerance)', () => {
    const boost = makeBoost({ startAt: '2026-12-24T16:00:00.000Z' });
    expect(boostStatus(boost, NOW)).toBe('scheduled');
    // 开始边界前 1s 内视为已生效（亚秒抖动容差，同 borrow 哲学）
    expect(isBoostActive(boost, new Date('2026-12-24T15:59:59.500Z'))).toBe(true);
    expect(isBoostActive(boost, new Date('2026-12-24T15:59:58.000Z'))).toBe(false);
  });

  it('expired at/after the end boundary (strict)', () => {
    expect(boostStatus(makeBoost(), new Date('2026-12-25T16:00:00.000Z'))).toBe('expired');
    expect(isBoostActive(makeBoost(), new Date('2026-12-25T15:59:59.999Z'))).toBe(true);
    expect(isBoostActive(makeBoost(), new Date('2026-12-25T16:00:00.000Z'))).toBe(false);
  });
});

// ── 合并纯函数 ──────────────────────────────────────────────────────────────

describe('applyBoostToRow', () => {
  const base = {
    id: 7, targetType: 'user', targetId: 8,
    rpm: 30, qps: 5, dailyTokens: 200_000_000, monthlyTokens: 3_000_000_000,
  };

  it('returns base unchanged when no boost / not yet active / expired', () => {
    expect(applyBoostToRow(base, null, 'user', 8, NOW)).toEqual(base);
    expect(applyBoostToRow(base, makeBoost({ startAt: '2026-12-24T16:00:00.000Z' }), 'user', 8, NOW)).toEqual(base);
    expect(applyBoostToRow(base, makeBoost({ expiresAt: '2026-12-22T16:00:00.000Z' }), 'user', 8, NOW)).toEqual(base);
  });

  it('overrides only the configured window; unconfigured fields keep base', () => {
    const merged = applyBoostToRow(base, makeBoost(), 'user', 8, NOW);
    expect(merged?.dailyTokens).toBe(500_000_000);   // 覆盖
    expect(merged?.monthlyTokens).toBe(3_000_000_000); // 未配置 → 原值
    expect(merged?.rpm).toBe(30); // rpm/qps 永不受临时额度影响
  });

  it('synthesises a row (default rpm/qps) when base is null but boost active', () => {
    const merged = applyBoostToRow(null, makeBoost({ monthlyTokens: 1_000_000_000 }), 'user', 8, NOW);
    expect(merged).toEqual({
      id: 0, targetType: 'user', targetId: 8,
      rpm: 60, qps: 10, // 与「无行 fallback」默认值相同，限流行为不变
      dailyTokens: 500_000_000, monthlyTokens: 1_000_000_000,
    });
  });
});

// ── Redis CRUD ──────────────────────────────────────────────────────────────

describe('quota boost Redis CRUD', () => {
  it('parses a stored boost', async () => {
    mockRedis.get.mockResolvedValue(JSON.stringify(makeBoost({ note: '冲量' })));
    const boost = await getQuotaBoost('user', 8);
    expect(boost?.dailyTokens).toBe(500_000_000);
    expect(boost?.note).toBe('冲量');
    expect(mockRedis.get).toHaveBeenCalledWith('llmgw:quotaboost:user:8');
  });

  it('fail-open: Redis error or malformed JSON → null', async () => {
    mockRedis.get.mockRejectedValue(new Error('down'));
    expect(await getQuotaBoost('user', 8)).toBeNull();

    mockRedis.get.mockResolvedValue('{not json');
    expect(await getQuotaBoost('user', 8)).toBeNull();
  });

  it('set writes with TTL = end + 24h and invalidates the cfg cache', async () => {
    const cfg = makeBoost(); // end = 2026-12-25T16:00Z
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-23T10:00:00Z'));
    try {
      await setQuotaBoost('user', 8, cfg);
      // TTL = (end 12-25T16:00Z + 24h) - now 12-23T10:00Z = 3天6小时 = 280800s
      expect(mockRedis.set).toHaveBeenCalledWith(
        'llmgw:quotaboost:user:8',
        JSON.stringify(cfg),
        'EX',
        280_800,
      );
      expect(invalidateSpy).toHaveBeenCalledWith('user', 8);
    } finally {
      vi.useRealTimers();
    }
  });

  it('clear deletes the key and invalidates (idempotent)', async () => {
    mockRedis.del.mockResolvedValue(1);
    expect(await clearQuotaBoost('user', 8)).toBe(true);
    expect(mockRedis.del).toHaveBeenCalledWith('llmgw:quotaboost:user:8');
    expect(invalidateSpy).toHaveBeenCalledWith('user', 8);

    mockRedis.del.mockResolvedValue(0);
    expect(await clearQuotaBoost('user', 8)).toBe(false); // key 不存在 → 幂等
  });
});

// ── getRateLimitConfig 注入（单一注入点行为钉死）────────────────────────────

describe('getRateLimitConfig boost injection', () => {
  function dbRow(daily: number | null, monthly: number | null) {
    mockDb.select.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn(async () => [{
            id: 7, targetType: 'user', targetId: 8, rpm: 30, qps: 5,
            dailyTokens: daily, monthlyTokens: monthly,
          }]),
        }),
      }),
    });
  }

  it('merges an active boost over the base row and caches the merged value', async () => {
    cacheMock.getRateLimitConfigCache.mockResolvedValue(undefined); // miss
    dbRow(200_000_000, 3_000_000_000);
    mockRedis.get.mockResolvedValue(JSON.stringify(makeBoost())); // active，daily=500M

    const row = await getRateLimitConfig('user', 8);
    expect(row?.dailyTokens).toBe(500_000_000);   // 合并
    expect(row?.monthlyTokens).toBe(3_000_000_000); // 保持
    expect(row?.rpm).toBe(30);
    // 缓存写入的是合并值（下游 5s 缓存内也按临时值执行）
    expect(cacheMock.setRateLimitConfigCache).toHaveBeenCalled();
    const cached = cacheMock.setRateLimitConfigCache.mock.calls[0][1];
    expect(cached?.dailyTokens).toBe(500_000_000);
  });

  it('returns base untouched when boost is absent', async () => {
    cacheMock.getRateLimitConfigCache.mockResolvedValue(undefined);
    dbRow(200_000_000, null);
    mockRedis.get.mockResolvedValue(null);

    const row = await getRateLimitConfig('user', 8);
    expect(row?.dailyTokens).toBe(200_000_000);
  });

  it('synthesises a row when base is null but boost active', async () => {
    cacheMock.getRateLimitConfigCache.mockResolvedValue(undefined);
    mockDb.select.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn(async () => []), // 无 rate_limits 行
        }),
      }),
    });
    mockRedis.get.mockResolvedValue(JSON.stringify(makeBoost()));

    const row = await getRateLimitConfig('user', 8);
    expect(row?.dailyTokens).toBe(500_000_000);
    expect(row?.rpm).toBe(60);
  });

  it('cache hit returns the cached (already-merged) value without touching Redis/DB', async () => {
    cacheMock.getRateLimitConfigCache.mockResolvedValue({
      id: 7, targetType: 'user', targetId: 8, rpm: 30, qps: 5,
      dailyTokens: 999, monthlyTokens: null,
    });
    const row = await getRateLimitConfig('user', 8);
    expect(row?.dailyTokens).toBe(999);
    expect(mockRedis.get).not.toHaveBeenCalled();
    expect(mockDb.select).not.toHaveBeenCalled();
  });

  it('skips boost entirely for the global row (id=null)', async () => {
    cacheMock.getRateLimitConfigCache.mockResolvedValue(undefined);
    mockDb.select.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn(async () => [{
            id: 1, targetType: 'global', targetId: null, rpm: 100, qps: 20,
            dailyTokens: null, monthlyTokens: null,
          }]),
        }),
      }),
    });
    const row = await getRateLimitConfig('global', null);
    expect(row?.rpm).toBe(100);
    expect(mockRedis.get).not.toHaveBeenCalled();
  });
});
