import { describe, it, expect, vi } from 'vitest';

// parseModelPricing's fail-open path logs a warning — createLogger needs
// loadConfig() which tests never run (same as model-policy.test.ts).
vi.mock('../src/utils/logger.js', () => ({
  createLogger: vi.fn(() => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: vi.fn(),
  })),
}));

// loadModelPricingMap queries virtual_models through getDb.
const pricingRows = vi.hoisted(() => [
  { modelId: 'gpt-4o', pricing: { mode: 'token', currency: 'USD', input: 2.5, output: 10, cache: 1.25 } },
  { modelId: 'qwen-vl-plus', pricing: { mode: 'per_image', currency: 'CNY', perImage: 0.2 } },
  { modelId: 'broken', pricing: { mode: 'nope', currency: 'EUR' } }, // fail-open → 不进 Map
  { modelId: 'free', pricing: null },
]);
const mockDb = vi.hoisted(() => ({
  select: vi.fn(() => ({
    from: vi.fn(async () => pricingRows),
  })),
}));
vi.mock('../src/db/index.js', () => ({ getDb: vi.fn(() => mockDb) }));

import {
  parseModelPricing,
  validatePricingInput,
  computeModelCost,
  loadModelPricingMap,
} from '../src/services/model-pricing.js';

// ── validatePricingInput(写入侧:严格)─────────────────────────────────────

describe('validatePricingInput', () => {
  it('null means "clear pricing"', () => {
    const r = validatePricingInput(null);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toBeNull();
  });

  it('accepts a token pricing and normalizes missing fields to 0', () => {
    const r = validatePricingInput({ mode: 'token', currency: 'CNY', input: 3 });
    expect(r.ok).toBe(true);
    if (r.ok && r.value) {
      expect(r.value).toEqual({ mode: 'token', currency: 'CNY', input: 3, output: 0, cache: 0, perImage: 0 });
    }
  });

  it('accepts a per_image pricing and drops token-mode fields', () => {
    const r = validatePricingInput({ mode: 'per_image', currency: 'USD', perImage: 0.04, input: 99 });
    expect(r.ok).toBe(true);
    if (r.ok && r.value) {
      expect(r.value).toEqual({ mode: 'per_image', currency: 'USD', input: 0, output: 0, cache: 0, perImage: 0.04 });
    }
  });

  it('rejects a bad mode / currency / negative / non-numeric price', () => {
    expect(validatePricingInput({ mode: 'per_token', currency: 'CNY' }).ok).toBe(false);
    expect(validatePricingInput({ mode: 'token', currency: 'EUR' }).ok).toBe(false);
    expect(validatePricingInput({ mode: 'token', currency: 'CNY', input: -1 }).ok).toBe(false);
    expect(validatePricingInput({ mode: 'token', currency: 'CNY', input: '3' }).ok).toBe(false);
    expect(validatePricingInput('token').ok).toBe(false);
  });
});

// ── parseModelPricing(读取侧:fail-open)───────────────────────────────────

describe('parseModelPricing', () => {
  it('returns null for null/undefined (unpriced)', () => {
    expect(parseModelPricing(null)).toBeNull();
    expect(parseModelPricing(undefined)).toBeNull();
  });

  it('returns null for malformed payloads instead of throwing', () => {
    expect(parseModelPricing('nope')).toBeNull();
    expect(parseModelPricing({ mode: 'token' })).toBeNull(); // currency 缺失
    expect(parseModelPricing({ mode: 'token', currency: 'CNY', input: '3' })).toBeNull();
  });

  it('normalizes a valid payload the same way the write path does', () => {
    expect(parseModelPricing({ mode: 'per_image', currency: 'CNY', perImage: 0.2 })).toEqual({
      mode: 'per_image',
      currency: 'CNY',
      input: 0,
      output: 0,
      cache: 0,
      perImage: 0.2,
    });
  });
});

// ── computeModelCost ────────────────────────────────────────────────────────

describe('computeModelCost', () => {
  const tokenPricing = parseModelPricing({ mode: 'token', currency: 'USD', input: 2.5, output: 10, cache: 1.25 })!;

  it('prices each token column per 1M with cache = read + write combined', () => {
    const cost = computeModelCost(tokenPricing, {
      promptTokens: 1_000_000,
      completionTokens: 500_000,
      cacheReadTokens: 2_000_000,
      cacheCreationTokens: 1_000_000,
      imageCount: 7,
    });
    // 1×2.5 + 0.5×10 + 3×1.25 = 11.25;imageCount 与 token 模式无关
    expect(cost).toBeCloseTo(11.25, 10);
  });

  it('missing price fields contribute 0', () => {
    const onlyInput = parseModelPricing({ mode: 'token', currency: 'CNY', input: 3 })!;
    const cost = computeModelCost(onlyInput, {
      promptTokens: 2_000_000,
      completionTokens: 100,
      cacheReadTokens: 50,
      cacheCreationTokens: 0,
      imageCount: 0,
    });
    expect(cost).toBeCloseTo(6, 10);
  });

  it('per_image mode multiplies imageCount by perImage', () => {
    const perImage = parseModelPricing({ mode: 'per_image', currency: 'CNY', perImage: 0.2 })!;
    const cost = computeModelCost(perImage, {
      promptTokens: 123,
      completionTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      imageCount: 5,
    });
    expect(cost).toBeCloseTo(1, 10);
  });

  it('null pricing costs 0', () => {
    expect(
      computeModelCost(null, {
        promptTokens: 1000,
        completionTokens: 1000,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        imageCount: 3,
      }),
    ).toBe(0);
  });
});

// ── loadModelPricingMap ─────────────────────────────────────────────────────

describe('loadModelPricingMap', () => {
  it('maps modelId → pricing, skipping unpriced / malformed rows', async () => {
    const map = await loadModelPricingMap();
    expect(map.size).toBe(2);
    expect(map.get('gpt-4o')?.currency).toBe('USD');
    expect(map.get('qwen-vl-plus')?.mode).toBe('per_image');
    expect(map.has('broken')).toBe(false);
    expect(map.has('free')).toBe(false);
  });
});
