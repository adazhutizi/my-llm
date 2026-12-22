import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

// POST / PATCH insert/update/select chain mocks. `select` always resolves one
// row so the PATCH existence check passes and the post-write re-select works.
const insertValues = vi.hoisted(() => vi.fn(async () => undefined));
const updateSet = vi.hoisted(() => vi.fn(() => ({ where: vi.fn(async () => undefined) })));
const currentRow = vi.hoisted(() => ({ id: 1, modelId: 'gpt-4o', isActive: true }));
const mockDb = vi.hoisted(() => ({
  insert: vi.fn(() => ({ values: insertValues })),
  update: vi.fn(() => ({ set: updateSet })),
  select: vi.fn(() => ({
    from: vi.fn(() => ({
      where: vi.fn(() => ({
        limit: vi.fn(async () => [currentRow]),
      })),
    })),
  })),
}));

vi.mock('../src/db/index.js', () => ({ getDb: vi.fn(() => mockDb) }));

import { adminModels } from '../src/routes/admin/models.js';

beforeEach(() => {
  vi.clearAllMocks();
});

function makeApp() {
  const app = new Hono();
  app.route('/admin/models', adminModels);
  return app;
}

const BASE = '/admin/models';

// ── pricing 校验(POST / PATCH 共用 validatePricingInput)─────────────────

describe('POST /admin/models - pricing', () => {
  const baseBody = {
    modelId: 'gpt-4o',
    displayName: 'GPT-4o',
    provider: 'openai',
    realModel: 'gpt-4o-2024-05-13',
  };

  it('stores a normalized token pricing on create', async () => {
    const app = makeApp();
    const res = await app.request(BASE, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...baseBody,
        pricing: { mode: 'token', currency: 'CNY', input: 3, output: 15, cache: 0.3 },
      }),
    });

    expect(res.status).toBe(201);
    const values = (insertValues.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect(values.pricing).toEqual({
      mode: 'token',
      currency: 'CNY',
      input: 3,
      output: 15,
      cache: 0.3,
      perImage: 0,
    });
  });

  it('defaults pricing to null when absent', async () => {
    const app = makeApp();
    const res = await app.request(BASE, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(baseBody),
    });

    expect(res.status).toBe(201);
    const values = (insertValues.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect(values.pricing).toBeNull();
  });

  it('rejects a malformed pricing with 400 (write side is strict)', async () => {
    const app = makeApp();
    const res = await app.request(BASE, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...baseBody, pricing: { mode: 'token', currency: 'EUR' } }),
    });

    expect(res.status).toBe(400);
    expect(insertValues).not.toHaveBeenCalled();
  });
});

describe('PATCH /admin/models/:id - pricing', () => {
  function patch(pricing: unknown) {
    const app = makeApp();
    return app.request(`${BASE}/1`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(pricing === undefined ? { displayName: 'x' } : { pricing }),
    });
  }

  it('updates pricing (normalized) when an object is sent', async () => {
    const res = await patch({ mode: 'per_image', currency: 'USD', perImage: 0.04 });
    expect(res.status).toBe(200);
    const setArg = (updateSet.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect(setArg.pricing).toEqual({
      mode: 'per_image',
      currency: 'USD',
      input: 0,
      output: 0,
      cache: 0,
      perImage: 0.04,
    });
  });

  it('clears pricing when null is sent', async () => {
    const res = await patch(null);
    expect(res.status).toBe(200);
    const setArg = (updateSet.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect(setArg.pricing).toBeNull();
  });

  it('leaves pricing untouched when the field is absent', async () => {
    const res = await patch(undefined);
    expect(res.status).toBe(200);
    const setArg = (updateSet.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect(setArg.pricing).toBeUndefined();
  });

  it('rejects malformed pricing with 400', async () => {
    const res = await patch({ mode: 'token', currency: 'CNY', input: -5 });
    expect(res.status).toBe(400);
    expect(mockDb.update).not.toHaveBeenCalled();
  });
});
