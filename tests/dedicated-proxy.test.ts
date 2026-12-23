import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { AuthContext } from '../src/middleware/auth.js';
import { dedicatedProxyMiddleware } from '../src/middleware/dedicated-proxy.js';
import { trackUsageAndEnforceQuota } from '../src/middleware/usage-track.js';

// dedicated-proxy 在流式 finally 里直接调 trackUsageAndEnforceQuota /
// persistRequestLog(不经中间件),mock 掉以免触碰 DB / Redis / 配额禁用。
// logger mock 同 passthrough.test.ts(避免 pino + getConfig 初始化副作用)。
vi.mock('../src/middleware/usage-track.js', () => ({
  trackUsage: vi.fn(),
  trackUsageAndEnforceQuota: vi.fn(),
}));
vi.mock('../src/middleware/request-log.js', () => ({ persistRequestLog: vi.fn() }));
vi.mock('../src/utils/logger.js', () => ({
  getLogger: () => ({
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
    child: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
  }),
}));

const fetchMock = vi.fn();

/** 装一个最小 Hono app:预置 dedicated AuthContext,处理交 dedicatedProxyMiddleware。 */
function buildApp(auth: Partial<AuthContext>) {
  const app = new Hono();
  app.use('*', (c, next) => {
    c.set('auth', { mode: 'dedicated', keyId: 1, ...auth } as AuthContext);
    c.set('requestId', 'req-test-1');
    return next();
  });
  app.use('*', dedicatedProxyMiddleware);
  app.all('/*', (c) => c.json({ error: 'unreachable' }, 500));
  return app;
}

const dedicatedAuth: Partial<AuthContext> = {
  mode: 'dedicated',
  keyId: 1,
  providerBaseUrl: 'https://api.example.com/v1',
  upstreamApiKey: 'sk-real',
  providerName: 'example',
  providerEstimateFallback: false,
};

describe('dedicatedProxyMiddleware (一对一透传)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('手动借调(borrowViaProvider)放行到后续路由,不透传上游', async () => {
    // 手动指定服务商的借调走普通密钥的 Provider 管线(模型路由+协议转换),
    // dedicatedProxy 必须 next() 放行——fetch 不应被调用,请求穿透到 buildApp
    // 的兜底 handler(500 'unreachable' 即证明穿透)。
    const app = buildApp({ ...dedicatedAuth, borrowViaProvider: true, borrowProviderName: 'borrowed-p' });

    const res = await app.request('/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ded_sk_x' },
      body: JSON.stringify({ model: 'gpt-4o', messages: [] }),
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: string }).error).toBe('unreachable');
  });

  it('流式响应 content-type 透传上游原值(charset 变体),其余上游头不透传', async () => {
    // 回归:stream() 裸调 c.newResponse 不带任何头,流式响应曾完全没有 content-type
    // (上游的 text/event-stream 只进了日志的 responseHeaders,没到客户端)。修复:
    // 单透传上游 content-type 原值,charset 变体原样保留;其余上游头(content-encoding
    // 已被 fetch 自动解压 / 上游 x-request-id 与网关回显双 id)刻意不透传。
    const sseBody = 'data: {"choices":[{"delta":{"content":"Hi"}}]}\n\ndata: [DONE]\n\n';
    fetchMock.mockResolvedValue(
      new Response(sseBody, {
        status: 200,
        headers: {
          'content-type': 'text/event-stream;charset=UTF-8',
          'content-encoding': 'gzip',
          'x-request-id': 'upstream-req-999',
        },
      }),
    );

    const app = buildApp(dedicatedAuth);
    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ded_sk_x' },
      body: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }], stream: true }),
    });
    await res.text();

    // 上游 URL = providerBaseUrl 的 origin + 客户端原始 path
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.example.com/v1/chat/completions');

    // 上游原值原样透传(含无空格 charset 变体)
    expect(res.headers.get('content-type')).toBe('text/event-stream;charset=UTF-8');
    // 其余上游头不透传
    expect(res.headers.get('content-encoding')).toBeNull();
    expect(res.headers.get('x-request-id')).toBeNull();

    // 流式 finally 走 trackUsageAndEnforceQuota(非裸 trackUsage):dedicated 跳过
    // quotaCheckMiddleware,流结束回调是唯一能跑「超限自动禁用」的时机——只记账
    // 不禁用曾让 dedicated 流式在配额 150% 时仍持续放行。
    expect(trackUsageAndEnforceQuota).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ model: 'gpt-4o' }),
    );
  });

  it('非流式响应透传上游 content-type(application/json 原样)', async () => {
    fetchMock.mockResolvedValue(
      new Response('{"ok":true}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const app = buildApp(dedicatedAuth);
    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ded_sk_x' },
      body: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] }),
    });

    expect(res.headers.get('content-type')).toBe('application/json');
    expect(res.status).toBe(200);
  });

  it('非 dedicated 密钥 no-op(直接 next)', async () => {
    const app = buildApp({ mode: 'app' } as Partial<AuthContext>);
    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o' }),
    });
    // 落到兜底路由 = middleware no-op 放行
    expect(fetchMock).not.toHaveBeenCalled();
    expect(res.status).toBe(500);
  });
});

// ── multipart(图像编辑)字节保真透传 ─────────────────────────────────────
// text() 读 body 会把二进制按 UTF-8 解码(U+FFFD 替换后重编码),发往上游的
// 图片文件即损坏;必须 arrayBuffer() 原样字节透传(2026-12 修)。

describe('dedicatedProxyMiddleware - multipart binary passthrough', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('forwards a multipart edits request as raw bytes (PNG magic survives)', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ data: [{ b64_json: 'x' }], usage: { input_tokens: 90, output_tokens: 4160 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const app = buildApp(dedicatedAuth);

    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xc2, 0x80, 0x00]);
    const fd = new FormData();
    fd.append('model', 'gpt-image-x');
    fd.append('image[]', new File([pngBytes], 'a.png', { type: 'image/png' }));

    const res = await app.request('/v1/images/edits', { method: 'POST', body: fd });
    expect(res.status).toBe(200);

    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(init.body).toBeInstanceOf(ArrayBuffer);
    // 逐字节搜索 PNG magic(0x89 'P' 'N' 'G')——text() 损坏时 0x89 会膨胀成
    // EF BF BD(U+FFFD),magic 序列对不上。不用 TextDecoder:Node 的 latin1
    // 实为 windows-1252(0x89→U+2030),字符串比较易踩映射坑。
    const bytes = new Uint8Array(init.body as ArrayBuffer);
    const hasPngMagic = Array.from(bytes).some(
      (_, i) => bytes[i] === 0x89 && bytes[i + 1] === 0x50 && bytes[i + 2] === 0x4e && bytes[i + 3] === 0x47,
    );
    expect(hasPngMagic).toBe(true);
    // 透传的 multipart content-type 原样保留(客户端 boundary 与字节一致)
    const headers = init.headers as Record<string, string>;
    const ctKey = Object.keys(headers).find((k) => k.toLowerCase() === 'content-type');
    expect(ctKey && headers[ctKey]).toContain('multipart/form-data');
  });
});
