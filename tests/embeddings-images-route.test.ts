import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

// Pins the 2026-09 fix: the embeddings / images passthrough routes must set
// usage (isError=true) on upstream >=400, mirroring the three chat routes'
// 2026-08 fix. Without it requestLogMiddleware's `if (!usage) return` skips
// persistence and the upstream 429/401 vanishes from /logs entirely.
// 完整链测试(requestLog + quotaCheck + 路由)所需:日志中间件落库走 DB、
// quotaCheck 走配额查询。均 mock 成 no-op(仅当限额/名单命中才有分支语义,
// 名单判定用真 parseModelPolicy,不需要 DB)。
const mockDb = vi.hoisted(() => ({
  insert: vi.fn(() => ({
    values: vi.fn(() => ({
      onDuplicateKeyUpdate: vi.fn(async () => ({})),
    })),
  })),
}));

vi.mock('../src/db/index.js', () => ({
  getDb: vi.fn(() => mockDb),
}));

vi.mock('../src/services/quota.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/quota.js')>();
  return {
    ...actual,
    getRateLimitConfig: vi.fn(async () => null),
    sumTokensUsed: vi.fn(async () => 0),
  };
});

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
import { imageEdits } from '../src/routes/openai/images-edits.js';
import { createProvider, getProviderConfig } from '../src/services/model-router.js';
import { BaseProvider, type UpstreamRequest } from '../src/providers/base.js';
import { requestLogMiddleware } from '../src/middleware/request-log.js';
import { quotaCheckMiddleware } from '../src/middleware/quota-check.js';
import type { AuthContext } from '../src/middleware/auth.js';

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
  app.route('/openai/v1/images/edits', imageEdits);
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

// ── /openai/v1/images/edits(multipart 透传)──────────────────────────────

// 真二进制(含 ≥0x80 字节 + PNG magic 0x89):一旦 body 被 text()/json() 首读,
// UTF-8 往返会把 0x89 变成 EF BF BD(U+FFFD)——用默认二进制钉死字节保真。
const PNG_MAGIC_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xc2, 0x80, 0x00];

function png(name: string, bytes: number[] = PNG_MAGIC_BYTES): File {
  return new File([new Uint8Array(bytes)], name, { type: 'image/png' });
}

describe('images edits multipart passthrough', () => {

  /** Capture what the route forwards upstream by mocking send. */
  function mockSend(status: number, body: unknown) {
    const send = vi.fn(async (_req: unknown) => ({ status, headers: {}, body }));
    mockedCreateProvider.mockReturnValue({ send } as never);
    return send;
  }

  /** Typed view of the UpstreamRequest the route handed to send(). */
  function upstreamOf(send: ReturnType<typeof mockSend>) {
    return send.mock.calls[0]?.[0] as {
      url: string;
      headers: Record<string, string>;
      body: FormData;
    };
  }

  async function runEdits(form: FormData) {
    const captured: CapturedUsage[] = [];
    const app = makeApp(captured);
    const res = await app.request('/openai/v1/images/edits', { method: 'POST', body: form });
    return { res, captured };
  }

  it('rebuilds the form with the real model, keeping files/fields verbatim (image[] repeated)', async () => {
    const send = mockSend(200, { data: [{ b64_json: 'x' }] });
    const form = new FormData();
    form.append('model', 'gpt-image-virt');
    form.append('prompt', 'add a red hat');
    form.append('n', '2');
    form.append('size', '1024x1024');
    form.append('image[]', png('a.png', [1, 2, 3]));
    form.append('image[]', png('b.png', [4, 5]));

    const { res, captured } = await runEdits(form);

    expect(res.status).toBe(200);
    const upstream = upstreamOf(send);
    expect(upstream.url).toBe('https://upstream.example.com/v1/images/edits');
    expect(upstream.body).toBeInstanceOf(FormData);
    expect(upstream.body.get('model')).toBe('text-embedding-3-real'); // virtual → real
    expect(upstream.body.get('prompt')).toBe('add a red hat');
    expect(upstream.body.get('size')).toBe('1024x1024');
    expect(upstream.body.getAll('image[]')).toHaveLength(2);
    expect((upstream.body.getAll('image[]')[0] as File).name).toBe('a.png');
    // n 来自 form 字符串字段,同 generations 口径
    expect(captured[0]).toMatchObject({ imageCount: 2, isError: false });
  });

  it('passes a single `image` field (non-bracketed name) through untouched', async () => {
    const send = mockSend(200, { data: [{ b64_json: 'x' }] });
    const form = new FormData();
    form.append('model', 'gpt-image-virt');
    form.append('prompt', 'remove background');
    form.append('image', png('single.png', [9]));
    form.append('mask', png('mask.png', [7]));

    const { res } = await runEdits(form);

    expect(res.status).toBe(200);
    expect((upstreamOf(send).body.get('image') as File).name).toBe('single.png');
    expect((upstreamOf(send).body.get('mask') as File).name).toBe('mask.png');
  });

  it('rejects a missing / non-string model with 400', async () => {
    mockSend(200, {});
    const noModel = new FormData();
    noModel.append('prompt', 'x');
    const res1 = await runEdits(noModel).then((r) => r.res);
    expect(res1.status).toBe(400);

    const fileAsModel = new FormData();
    fileAsModel.append('model', png('m.png', [1]));
    const res2 = await runEdits(fileAsModel).then((r) => r.res);
    expect(res2.status).toBe(400);
  });

  it('rejects anthropic providers with 400 (no image editing upstream)', async () => {
    // resolveModelWithBorrow 的 mock 组合内部 await getProviderConfig()——
    // 单次覆盖为 anthropic 即可命中路由的类型分支。
    vi.mocked(getProviderConfig).mockResolvedValueOnce({
      baseUrl: 'https://upstream.example.com/v1',
      apiKey: 'sk-upstream',
      apiType: 'anthropic',
      estimateFallback: false,
    } as never);
    mockSend(200, {});
    const form = new FormData();
    form.append('model', 'gpt-image-virt');
    form.append('prompt', 'x');
    const { res } = await runEdits(form);
    expect(res.status).toBe(400);
  });

  it('marks usage isError=true on upstream 429 so the request log persists', async () => {
    mockSend(429, { error: { message: 'Rate limit reached', type: 'rate_limit_error' } });
    const form = new FormData();
    form.append('model', 'gpt-image-virt');
    form.append('prompt', 'x');
    const { res, captured } = await runEdits(form);
    expect(res.status).toBe(429);
    expect(captured[0]).toMatchObject({
      model: 'gpt-image-virt',
      promptTokens: 0,
      completionTokens: 0,
      isError: true,
    });
  });

  it('records gpt-image token usage (cache peeled) + imageCount from form n', async () => {
    mockSend(200, {
      data: [{ b64_json: 'x' }],
      usage: {
        type: 'tokens',
        input_tokens: 120,
        input_tokens_details: { text_tokens: 100, image_tokens: 20, cached_tokens: 30 },
        output_tokens: 4160,
      },
    });
    const form = new FormData();
    form.append('model', 'gpt-image-virt');
    form.append('prompt', 'x');
    form.append('n', '3');
    const { captured } = await runEdits(form);
    expect(captured[0]).toMatchObject({
      promptTokens: 90, // 120 - 30 cached
      completionTokens: 4160,
      cacheReadTokens: 30,
      imageCount: 3,
      isError: false,
    });
  });

  it('defaults imageCount to 1 when n is absent or malformed (form string field)', async () => {
    mockSend(200, { data: [{ b64_json: 'x' }] });
    const base = new FormData();
    base.append('model', 'gpt-image-virt');
    base.append('prompt', 'x');
    expect((await runEdits(base)).captured[0]).toMatchObject({ imageCount: 1 });

    const malformed = new FormData();
    malformed.append('model', 'gpt-image-virt');
    malformed.append('prompt', 'x');
    malformed.append('n', 'abc');
    expect((await runEdits(malformed)).captured[0]).toMatchObject({ imageCount: 1 });
  });
});

// ── BaseProvider.send() 的 multipart 分支(不被上面的 createProvider mock 覆盖)──

describe('BaseProvider.send() FormData handling', () => {
  it('forwards a FormData body verbatim and strips Content-Type (fetch generates boundary)', async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    class TestProvider extends BaseProvider {
      name = 'test';
      transformRequest(): UpstreamRequest { throw new Error('unused'); }
      transformResponse(r: unknown) { return r as never; }
      transformStreamChunk() { return null; }
    }

    const form = new FormData();
    form.append('model', 'real-image-model');
    form.append('image', png('a.png', [1, 2, 3]));

    const res = await new TestProvider({ baseUrl: 'https://up.example', apiKey: 'sk' }).send({
      url: 'https://up.example/v1/images/edits',
      method: 'POST',
      headers: { Authorization: 'Bearer sk', 'Content-Type': 'multipart/form-data; boundary=STALE' },
      body: form,
    });

    expect(res.status).toBe(200);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://up.example/v1/images/edits');
    // FormData 原样交给 fetch(不 stringify),且陈旧的 Content-Type 被剥掉
    expect(init.body).toBeInstanceOf(FormData);
    expect((init.body as FormData).get('model')).toBe('real-image-model');
    const headers = init.headers as Record<string, string>;
    expect(Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')).toBe(false);
    expect(headers.Authorization).toBe('Bearer sk');

    vi.unstubAllGlobals();
  });
});

// ── 完整链:requestLog(pre-response)+ quotaCheck + handler 三处各自解析 ───
// 同一 multipart 请求被三个阶段各 parseBody 一次——依赖 Hono 首读后缓存原始
// body 文本的机制,三处解析必须互不冲突(顺序:日志元信息 → 模型名单 → 透传)。

describe('images edits full middleware chain', () => {
  function makeChainApp(
    policy: { mode: 'allow'; models: string[] } | null,
    captured?: CapturedUsage[],
  ) {
    const app = new Hono();
    const auth: AuthContext = {
      mode: 'user',
      keyId: 1,
      ...(policy ? { permissions: { modelPolicy: policy } } : {}),
    } as AuthContext;
    app.use('*', (c, next) => {
      c.set('auth', auth);
      c.set('requestId', 'req-edits-chain-1');
      return next();
    });
    app.use('*', requestLogMiddleware);
    app.use('*', quotaCheckMiddleware);
    if (captured) {
      // 必须注册在 route 之前(Hono 按注册顺序,route 之后不再执行)
      app.use('*', async (c, next) => {
        await next();
        const usage = c.get('usage') as CapturedUsage | undefined;
        if (usage) captured.push(usage);
      });
    }
    app.route('/openai/v1/images/edits', imageEdits);
    return app;
  }

  function editsForm(model: string) {
    const form = new FormData();
    form.append('model', model);
    form.append('prompt', 'add a hat');
    form.append('n', '2');
    form.append('image[]', png('a.png')); // 默认真二进制(PNG magic)
    return form;
  }

  it('requestLog metadata → model-policy 403 → route passthrough all work on ONE request', async () => {
    // 名单外模型:quotaCheck 的 multipart fallback 必须在日志中间件已消费过
    // body 的情况下仍能读到 model(否则名单被绕过)。
    const app = makeChainApp({ mode: 'allow', models: ['gpt-image-virt'] });
    const res = await app.request('/openai/v1/images/edits', { method: 'POST', body: editsForm('gpt-4o') });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('model_not_allowed');
    // 403 = 入口层拒绝:usage 未设 → 不落日志(设计行为,同 modelPolicy 403)
    expect(mockDb.insert).not.toHaveBeenCalled();
  });

  it('allowlisted model passes all three stages: log metadata captured + upstream FormData + usage set', async () => {
    const send = vi.fn(async (_req: unknown) => ({
      status: 200,
      headers: {},
      body: { data: [{ b64_json: 'x' }], usage: { input_tokens: 90, output_tokens: 4160 } },
    }));
    mockedCreateProvider.mockReturnValue({ send } as never);

    const captured: CapturedUsage[] = [];
    const app = makeChainApp({ mode: 'allow', models: ['gpt-image-virt'] }, captured);

    const res = await app.request('/openai/v1/images/edits', { method: 'POST', body: editsForm('gpt-image-virt') });

    expect(res.status).toBe(200);
    // ① handler 阶段:换好真实模型名的 FormData 到达上游(第三处解析没被前两处破坏)
    const upstream = send.mock.calls[0]?.[0] as { url: string; body: FormData };
    expect(upstream.url).toBe('https://upstream.example.com/v1/images/edits');
    expect(upstream.body.get('model')).toBe('text-embedding-3-real');
    expect((upstream.body.getAll('image[]')[0] as File).name).toBe('a.png');
    // ② 日志:usage 已设 → 两表落库,请求体是元信息而非 null;File.size 是
    //    真值(字节保真——若 text() 首读损坏,size 会从 12 膨胀)
    expect(mockDb.insert).toHaveBeenCalledTimes(2);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const results = mockDb.insert.mock.results as any;
    const detailValues = results[1].value.values.mock.calls[0][0];
    expect(detailValues.requestBody).toMatchObject({
      model: 'gpt-image-virt',
      n: '2',
      'image[]': [{ __file: 'a.png', size: 12, type: 'image/png' }],
    });
    // ②b 字节保真:上游收到的 File 内容与原始 PNG magic 逐字节一致
    //    (UTF-8 往返损坏时 0x89 → EF BF BD,首个字节就会对不上)
    const upFile = upstream.body.getAll('image[]')[0] as File;
    expect([...new Uint8Array(await upFile.arrayBuffer())]).toEqual(PNG_MAGIC_BYTES);
    // ③ usage(token + 张数)供记账
    expect(captured[0]).toMatchObject({ promptTokens: 90, completionTokens: 4160, imageCount: 2, isError: false });
  });
});
