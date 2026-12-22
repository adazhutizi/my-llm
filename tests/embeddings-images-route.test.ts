import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

// Pins the 2026-09 fix: the embeddings / images passthrough routes must set
// usage (isError=true) on upstream >=400, mirroring the three chat routes'
// 2026-08 fix. Without it requestLogMiddleware's `if (!usage) return` skips
// persistence and the upstream 429/401 vanishes from /logs entirely.
vi.mock('../src/services/model-router.js', () => {
  const resolveModel = vi.fn(async (_modelId: string) => ({ provider: 'openai-main', realModel: 'text-embedding-3-real' }));
  const getProviderConfig = vi.fn(async (_providerName: string) => ({
    baseUrl: 'https://upstream.example.com/v1',
    apiKey: 'sk-upstream',
    apiType: 'openai',
    estimateFallback: false,
  }));
  // 路由现走 resolveModelWithBorrow（借调限定+凭证覆盖）；mock 组合两个被 mock
  // 的底层函数，非借调场景（borrowOverrideFromAuth 返回 undefined）行为等价。
  const resolveModelWithBorrow = vi.fn(async (modelId: string, borrow?: { providerName: string; apiKey: string }) => {
    const resolved = await resolveModel(modelId);
    const providerCfg = await getProviderConfig(resolved.provider);
    if (borrow) providerCfg.apiKey = borrow.apiKey;
    return { resolved, providerCfg };
  });
  return {
    resolveModel,
    getProviderConfig,
    createProvider: vi.fn(),
    resolveModelWithBorrow,
    borrowOverrideFromAuth: vi.fn(() => undefined),
  };
});

import { embeddings } from '../src/routes/openai/embeddings.js';
import { imageGenerations } from '../src/routes/openai/images-generations.js';
import { createProvider } from '../src/services/model-router.js';

// getLogger 需先 createLogger() 初始化全局单例;mock 成 no-op(项目测试惯例,
// 见 passthrough.test.ts)。路由 ≥400 分支现会经 logUpstreamError 打控制台日志。
vi.mock('../src/utils/logger.js', () => ({
  getLogger: () => ({
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
    child: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
  }),
}));

const mockedCreateProvider = vi.mocked(createProvider);

beforeEach(() => {
  vi.clearAllMocks();
});

interface CapturedUsage {
  model?: string;
  provider?: string;
  promptTokens?: number;
  completionTokens?: number;
  imageCount?: number;
  isError?: boolean;
}

function makeApp(captured: CapturedUsage[]) {
  const app = new Hono();
  // Post-response capture: reads what the route set via c.set('usage') — the
  // exact signal requestLogMiddleware branches on.
  app.use('*', async (c, next) => {
    await next();
    const usage = c.get('usage') as CapturedUsage | undefined;
    if (usage) captured.push(usage);
  });
  app.route('/openai/v1/embeddings', embeddings);
  app.route('/openai/v1/images/generations', imageGenerations);
  return app;
}

describe('embeddings + images upstream error logging', () => {
  it('marks usage isError=true on upstream 429 so the request log persists', async () => {
    mockedCreateProvider.mockReturnValue({
      send: vi.fn(async () => ({
        status: 429,
        headers: {},
        body: { error: { message: 'Rate limit reached', type: 'rate_limit_error' } },
      })),
    } as never);

    const captured: CapturedUsage[] = [];
    const app = makeApp(captured);

    const res = await app.request('/openai/v1/embeddings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'text-embedding-virt', input: 'hello' }),
    });

    expect(res.status).toBe(429);
    // Without c.set('usage', …isError) the row silently disappears from /logs.
    expect(captured).toEqual([
      {
        model: 'text-embedding-virt',
        provider: 'openai-main',
        promptTokens: 0,
        completionTokens: 0,
        isError: true,
      },
    ]);
  });

  it('propagates upstream 429 verbatim (5xx would become 502)', async () => {
    mockedCreateProvider.mockReturnValue({
      send: vi.fn(async () => ({ status: 500, headers: {}, body: { error: 'boom' } })),
    } as never);

    const captured: CapturedUsage[] = [];
    const app = makeApp(captured);

    const res = await app.request('/openai/v1/images/generations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'dall-e-virt', prompt: 'a cat' }),
    });

    expect(res.status).toBe(502);
    expect(captured[0]?.isError).toBe(true);
  });

  it('still records normal usage (isError=false) on success', async () => {
    mockedCreateProvider.mockReturnValue({
      send: vi.fn(async () => ({
        status: 200,
        headers: {},
        body: { data: [{ embedding: [0.1] }], usage: { prompt_tokens: 3, total_tokens: 3 } },
      })),
    } as never);

    const captured: CapturedUsage[] = [];
    const app = makeApp(captured);

    const res = await app.request('/openai/v1/embeddings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'text-embedding-virt', input: 'hello' }),
    });

    expect(res.status).toBe(200);
    expect(captured[0]).toMatchObject({ promptTokens: 3, isError: false });
  });
});

// ── 生图张数记账(按张计费的用量来源)─────────────────────────────────────

describe('images generation imageCount tracking', () => {
  function mockSuccess() {
    mockedCreateProvider.mockReturnValue({
      send: vi.fn(async () => ({
        status: 200,
        headers: {},
        body: { data: [{ url: 'https://cdn.example.com/a.png' }] },
      })),
    } as never);
  }

  async function run(body: Record<string, unknown>) {
    const captured: CapturedUsage[] = [];
    const app = makeApp(captured);
    const res = await app.request('/openai/v1/images/generations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(200);
    return captured[0];
  }

  it('defaults imageCount to 1 when n is absent (API default)', async () => {
    mockSuccess();
    const usage = await run({ model: 'dall-e-virt', prompt: 'a cat' });
    expect(usage).toMatchObject({ imageCount: 1, isError: false });
  });

  it('records the requested n as imageCount', async () => {
    mockSuccess();
    const usage = await run({ model: 'dall-e-virt', prompt: 'a cat', n: 5 });
    expect(usage?.imageCount).toBe(5);
  });

  it('falls back to 1 for malformed / non-positive n', async () => {
    mockSuccess();
    expect((await run({ model: 'dall-e-virt', prompt: 'x', n: 'abc' }))?.imageCount).toBe(1);
    expect((await run({ model: 'dall-e-virt', prompt: 'x', n: 0 }))?.imageCount).toBe(1);
    expect((await run({ model: 'dall-e-virt', prompt: 'x', n: -3 }))?.imageCount).toBe(1);
    expect((await run({ model: 'dall-e-virt', prompt: 'x', n: 2.9 }))?.imageCount).toBe(2);
  });
});

// ── gpt-image 系列 token 记账(token 计费的用量来源)──────────────────────

describe('images generation token usage tracking', () => {
  // gpt-image 系列响应带 OpenAI 形态 usage(input_tokens 已含 cached 子集),
  // 经 splitOpenAIUsage 拆解——与 chat 链路同口径,防 cache 双计。
  function mockSuccessWithUsage(usage: unknown) {
    mockedCreateProvider.mockReturnValue({
      send: vi.fn(async () => ({
        status: 200,
        headers: {},
        body: { data: [{ url: 'https://cdn.example.com/a.png' }], usage },
      })),
    } as never);
  }

  async function run(body: Record<string, unknown>) {
    const captured: CapturedUsage[] = [];
    const app = makeApp(captured);
    const res = await app.request('/openai/v1/images/generations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(200);
    return captured[0];
  }

  it('records token usage from a gpt-image style response (cached peeled out of input)', async () => {
    mockSuccessWithUsage({
      type: 'tokens',
      input_tokens: 120,
      input_tokens_details: { text_tokens: 100, image_tokens: 20, cached_tokens: 30 },
      output_tokens: 4160,
    });
    const usage = await run({ model: 'gpt-image-virt', prompt: 'a cat', n: 2 });
    expect(usage).toMatchObject({
      promptTokens: 90, // 120 - 30 cached
      completionTokens: 4160,
      cacheReadTokens: 30,
      imageCount: 2,
      isError: false,
    });
  });

  it('records tokens without cache details verbatim', async () => {
    mockSuccessWithUsage({ input_tokens: 15, output_tokens: 1056 });
    const usage = await run({ model: 'gpt-image-virt', prompt: 'a cat' });
    expect(usage).toMatchObject({
      promptTokens: 15,
      completionTokens: 1056,
      cacheReadTokens: 0,
      imageCount: 1,
    });
  });

  it('keeps zeros when the response has no usage (legacy DALL·E per-image billing)', async () => {
    mockSuccessWithUsage(undefined);
    const usage = await run({ model: 'dall-e-virt', prompt: 'a cat' });
    expect(usage).toMatchObject({
      promptTokens: 0,
      completionTokens: 0,
      imageCount: 1,
      isError: false,
    });
  });
});
