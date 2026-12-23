import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import type { AuthContext } from '../src/middleware/auth.js';
import type { UsageData } from '../src/middleware/usage-track.js';

// Shared mock DB — vi.hoisted so it exists before vi.mock factories run.
// persistRequestLog calls db.insert() twice (requestLogs + requestDetails),
// each followed by .values().onDuplicateKeyUpdate().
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

import { requestLogMiddleware } from '../src/middleware/request-log.js';

beforeEach(() => {
  vi.clearAllMocks();
});

// Drive the middleware with a real Hono app. The setup handler seeds whatever
// context a given route would have left behind: `usage` is set by non-streaming
// handlers (and by dedicated-proxy's non-streaming branch on upstream errors),
// while streaming handlers deliberately leave it unset (their stream callback
// persists the log itself). The route returns a 429 to mirror the dedicated
// regression scenario.
function makeApp(auth: AuthContext, usage: UsageData | undefined) {
  const app = new Hono();
  app.use('*', (c, next) => {
    c.set('auth', auth);
    c.set('requestId', 'req-test-1');
    if (usage !== undefined) c.set('usage', usage);
    return next();
  });
  app.use('*', requestLogMiddleware);
  app.post('/test', (c) => c.json({ error: 'rate_limit' }, 429));
  return app;
}

const auth: AuthContext = { mode: 'dedicated', keyId: 1 } as AuthContext;

const errorUsage: UsageData = {
  model: 'gpt-4',
  provider: 'openai',
  promptTokens: 0,
  completionTokens: 0,
  isError: true,
};

describe('requestLogMiddleware - dedicated stream:true + non-SSE response', () => {
  it('logs when client sent stream:true but handler set usage (dedicated 429 regression)', async () => {
    // dedicated-proxy's non-streaming branch (upstream returned a non-SSE 429
    // despite the client requesting stream:true) sets usage with isError=true.
    // This MUST be logged — the old requestBody.stream skip dropped it.
    const app = makeApp(auth, errorUsage);
    await app.request('/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ stream: true, model: 'gpt-4' }),
    });

    // persistRequestLog inserts into requestLogs + requestDetails ⇒ 2 inserts.
    expect(mockDb.insert).toHaveBeenCalledTimes(2);
  });

  it('skips streaming requests whose handler left usage unset (stream callback persists)', async () => {
    // Real stream handlers leave usage === undefined at streamSSE resolve time;
    // the callback sets usage + persists later. The middleware must skip here.
    const app = makeApp(auth, undefined);
    await app.request('/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ stream: true, model: 'gpt-4' }),
    });

    expect(mockDb.insert).not.toHaveBeenCalled();
  });

  it('logs non-streaming requests as a baseline (unchanged behavior)', async () => {
    const app = makeApp(auth, errorUsage);
    await app.request('/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ stream: false, model: 'gpt-4' }),
    });

    expect(mockDb.insert).toHaveBeenCalledTimes(2);
  });
});

describe('requestLogMiddleware - GET /openai/v1/models listing exemption', () => {
  function makeModelsApp(authCtx: AuthContext) {
    const app = new Hono();
    app.use('*', (c, next) => {
      c.set('auth', authCtx);
      c.set('requestId', 'req-models-1');
      return next();
    });
    app.use('*', requestLogMiddleware);
    app.get('/openai/v1/models', (c) =>
      c.json({ object: 'list', data: [{ id: 'qwen-flash' }] }),
    );
    return app;
  }

  it('logs the local models listing even though the handler sets no usage', async () => {
    const app = makeModelsApp(auth);
    await app.request('/openai/v1/models', { method: 'GET' });

    // requestLogs + requestDetails ⇒ 2 inserts despite usage being unset.
    expect(mockDb.insert).toHaveBeenCalledTimes(2);

    // usage === undefined ⇒ model/provider/token columns persist as null.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const results = mockDb.insert.mock.results as any;
    const summaryValues = results[0].value.values.mock.calls[0][0];
    expect(summaryValues.model).toBeNull();
    expect(summaryValues.provider).toBeNull();
    expect(summaryValues.promptTokens).toBeNull();
    expect(summaryValues.statusCode).toBe(200);
  });

  it('still skips GET on other paths with no usage (404s stay unlogged)', async () => {
    // makeApp only registers POST /test — a GET there is a Hono 404 that still
    // passes through the middleware chain: the exemption must not widen.
    const app = makeApp(auth, undefined);
    await app.request('/test', { method: 'GET' });
    expect(mockDb.insert).not.toHaveBeenCalled();
  });
});

describe('requestLogMiddleware - multipart/form-data metadata capture', () => {
  it('captures string fields verbatim and files as metadata (not raw bytes)', async () => {
    // /images/edits 等表单类请求的 request_body 不再恒 null:字符串字段原样、
    // 文件记 {__file,size,type} 元信息(文件内容不落库)。
    const app = makeApp(auth, errorUsage);
    const form = new FormData();
    form.append('model', 'gpt-image-virt');
    form.append('prompt', 'add a hat');
    form.append('n', '2');
    form.append('image[]', new File([new Uint8Array([1, 2, 3])], 'a.png', { type: 'image/png' }));
    await app.request('/test', { method: 'POST', body: form });

    expect(mockDb.insert).toHaveBeenCalledTimes(2);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const results = mockDb.insert.mock.results as any;
    const detailValues = results[1].value.values.mock.calls[0][0];
    expect(detailValues.requestBody).toEqual({
      model: 'gpt-image-virt',
      prompt: 'add a hat',
      n: '2',
      'image[]': [{ __file: 'a.png', size: 3, type: 'image/png' }],
    });
  });
});

describe('requestLogMiddleware - multipart content-type 大小写变体', () => {
  it('treats MULTIPART/FORM-DATA (any case) as multipart — byte-safe path must not silently regress', async () => {
    // HTTP 语义上 media type 大小写不敏感;判断若区分大小写,大写变体会走回
    // json() 首读路径,二进制损坏悄悄回归。手工构造 multipart 原始字节以精确
    // 控制 content-type 大小写(undici 编码 FormData 时总是生成小写)。
    const app = makeApp(auth, errorUsage);
    const boundary = 'testcase-boundary';
    const enc = new TextEncoder();
    const head = enc.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\ngpt-image-virt\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="a.png"\r\nContent-Type: image/png\r\n\r\n`,
    );
    const png = new Uint8Array([0x89, 0x50]); // 二进制:size=2 证明字节保真
    const tail = enc.encode(`\r\n--${boundary}--\r\n`);
    const raw = new Uint8Array(head.length + png.length + tail.length);
    raw.set(head);
    raw.set(png, head.length);
    raw.set(tail, head.length + png.length);

    const res = await app.request('/test', {
      method: 'POST',
      headers: { 'content-type': `MULTIPART/FORM-DATA; boundary=${boundary}` },
      body: raw,
    });

    expect(res.status).toBe(429); // handler 正常执行(makeApp 的 /test 返回 429)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const results = mockDb.insert.mock.results as any;
    const detailValues = results[1].value.values.mock.calls[0][0];
    // 走了 multipart 元信息路径(而非 json 失败 null),且 size=2(未膨胀)。
    // 单值字段(非 image[] 重复)保持标量形态。
    expect(detailValues.requestBody).toMatchObject({
      model: 'gpt-image-virt',
      image: { __file: 'a.png', size: 2, type: 'image/png' },
    });
  });
});
