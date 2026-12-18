import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

vi.mock('../src/db/repositories/api-keys.js', () => ({
  listApiKeys: vi.fn(),
  getApiKeyById: vi.fn(),
  revokeApiKey: vi.fn(),
  regenerateApiKey: vi.fn(),
  deleteApiKey: vi.fn(),
  updateApiKey: vi.fn(),
  getApiKeySecret: vi.fn(),
  providerExists: vi.fn(),
  setApiKeyBorrow: vi.fn(),
  clearApiKeyBorrow: vi.fn(),
  getDedicatedCredentialSnapshot: vi.fn(),
  getProviderDefaultKey: vi.fn(),
}));

vi.mock('../src/services/api-key.js', () => ({
  createApiKey: vi.fn(),
  generateApiKey: vi.fn(),
}));

// 自助轮换端点记审计日志（pino warn）——getLogger 未初始化即抛，须 mock。
const mockLogger = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('../src/utils/logger.js', () => ({
  createLogger: () => mockLogger,
  getLogger: () => mockLogger,
}));

import { adminApiKeys } from '../src/routes/admin/api-keys.js';
import {
  getApiKeyById,
  updateApiKey,
  regenerateApiKey,
  setApiKeyBorrow,
  clearApiKeyBorrow,
  getDedicatedCredentialSnapshot,
  getProviderDefaultKey,
  providerExists,
} from '../src/db/repositories/api-keys.js';
import { createApiKey, generateApiKey } from '../src/services/api-key.js';

const mockedGetApiKeyById = vi.mocked(getApiKeyById);
const mockedUpdateApiKey = vi.mocked(updateApiKey);
const mockedCreateApiKey = vi.mocked(createApiKey);
const mockedGenerateApiKey = vi.mocked(generateApiKey);
const mockedRegenerateApiKey = vi.mocked(regenerateApiKey);
const mockedSetApiKeyBorrow = vi.mocked(setApiKeyBorrow);
const mockedClearApiKeyBorrow = vi.mocked(clearApiKeyBorrow);
const mockedGetSnapshot = vi.mocked(getDedicatedCredentialSnapshot);
const mockedGetProviderDefaultKey = vi.mocked(getProviderDefaultKey);
const mockedProviderExists = vi.mocked(providerExists);

const validPolicy = {
  mode: 'allow',
  models: ['gpt-4o'],
  limits: { 'gpt-4o': { dailyTokens: 1_000_000, monthlyTokens: null } },
};

const existingKey = {
  id: 1,
  keySecret: 'usr_sk_x',
  keyPrefix: 'usr_sk_x',
  mode: 'user',
  userId: 10,
  appId: null,
  providerId: null,
  upstreamApiKeyEnc: null,
  name: 'K1',
  permissions: null,
  status: 'active',
  expiresAt: null,
  createdAt: new Date(),
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('POST /admin/api-keys - modelPolicy validation', () => {
  function makeApp() {
    const app = new Hono();
    app.route('/', adminApiKeys);
    return app;
  }

  it('accepts a valid modelPolicy and passes permissions through', async () => {
    mockedCreateApiKey.mockResolvedValue({
      record: existingKey,
      plainText: 'usr_sk_new',
    } as never);

    const res = await makeApp().request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'user',
        userId: 10,
        name: 'K1',
        permissions: { modelPolicy: validPolicy },
      }),
    });

    expect(res.status).toBe(201);
    expect(mockedCreateApiKey).toHaveBeenCalledWith(
      expect.objectContaining({ permissions: { modelPolicy: validPolicy } })
    );
  });

  it('rejects a malformed modelPolicy with 400 and does not create', async () => {
    const res = await makeApp().request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'user',
        userId: 10,
        permissions: { modelPolicy: { mode: 'whitelist', models: [] } },
      }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain('modelPolicy');
    expect(mockedCreateApiKey).not.toHaveBeenCalled();
  });

  it('leaves requests without permissions untouched', async () => {
    mockedCreateApiKey.mockResolvedValue({
      record: existingKey,
      plainText: 'usr_sk_new',
    } as never);

    const res = await makeApp().request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'user', userId: 10, name: 'K1' }),
    });

    expect(res.status).toBe(201);
    expect(mockedCreateApiKey).toHaveBeenCalledWith(
      expect.objectContaining({ permissions: undefined })
    );
  });
});

describe('PATCH /admin/api-keys/:id - modelPolicy validation', () => {
  function makeApp() {
    const app = new Hono();
    app.route('/', adminApiKeys);
    return app;
  }

  it('accepts a valid modelPolicy on update', async () => {
    mockedGetApiKeyById.mockResolvedValue(existingKey as never);
    mockedGetApiKeyById.mockResolvedValueOnce(existingKey as never);
    mockedUpdateApiKey.mockResolvedValue();
    // second getApiKeyById call returns the updated row
    mockedGetApiKeyById.mockResolvedValue({ ...existingKey, permissions: { modelPolicy: validPolicy } } as never);

    const res = await makeApp().request('/1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ permissions: { modelPolicy: validPolicy } }),
    });

    expect(res.status).toBe(200);
    expect(mockedUpdateApiKey).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ permissions: { modelPolicy: validPolicy } })
    );
  });

  it('rejects a malformed modelPolicy with 400 and does not update', async () => {
    mockedGetApiKeyById.mockResolvedValue(existingKey as never);

    const res = await makeApp().request('/1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        permissions: { modelPolicy: { mode: 'allow', models: ['ok', 123] } },
      }),
    });

    expect(res.status).toBe(400);
    expect(mockedUpdateApiKey).not.toHaveBeenCalled();
  });
});

describe('PATCH /admin/api-keys/:id - dedicated re-binding clears borrow', () => {
  function makeApp() {
    const app = new Hono();
    app.route('/', adminApiKeys);
    return app;
  }

  const dedicatedKey = {
    ...existingKey,
    id: 7,
    mode: 'dedicated',
    userId: null,
    providerId: 2,
    upstreamApiKeyEnc: 'sk-original',
    borrow: null,
  };

  function patch(body: unknown, id = 7) {
    return makeApp().request(`/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  it('clears an active/scheduled borrow when re-binding the provider', async () => {
    mockedGetApiKeyById.mockResolvedValue(dedicatedKey as never);
    mockedProviderExists.mockResolvedValue(true);
    mockedUpdateApiKey.mockResolvedValue();
    mockedClearApiKeyBorrow.mockResolvedValue();

    const res = await patch({ providerId: 3, upstreamApiKey: 'sk-new' });

    expect(res.status).toBe(200);
    // 换绑 = 新生命周期：借调快照必须随之解除，否则 authMiddleware 的
    // dedicated 分支按 borrowed_* 覆盖新绑定，换绑静默不生效（不限期借调
    // 尤其永不回退——「同时更换服务商和密钥后无法使用」的根因）。
    expect(mockedClearApiKeyBorrow).toHaveBeenCalledWith(7);
    expect(mockedUpdateApiKey).toHaveBeenCalledWith(
      7,
      expect.objectContaining({ providerId: 3, upstreamApiKey: 'sk-new' }),
    );
  });

  it('clears the borrow when only rotating the upstream key', async () => {
    mockedGetApiKeyById.mockResolvedValue(dedicatedKey as never);
    mockedUpdateApiKey.mockResolvedValue();
    mockedClearApiKeyBorrow.mockResolvedValue();

    const res = await patch({ name: 'K1', upstreamApiKey: 'sk-rotated' });

    expect(res.status).toBe(200);
    expect(mockedClearApiKeyBorrow).toHaveBeenCalledWith(7);
    expect(mockedUpdateApiKey).toHaveBeenCalledWith(
      7,
      expect.objectContaining({ upstreamApiKey: 'sk-rotated' }),
    );
  });

  it('keeps the borrow when only renaming or changing expiry', async () => {
    mockedGetApiKeyById.mockResolvedValue(dedicatedKey as never);
    mockedUpdateApiKey.mockResolvedValue();

    const res = await patch({ name: 'renamed', expiresAt: null });

    expect(res.status).toBe(200);
    expect(mockedClearApiKeyBorrow).not.toHaveBeenCalled();
  });

  it('rejects upstreamApiKey on non-dedicated keys with 400', async () => {
    mockedGetApiKeyById.mockResolvedValue(existingKey as never);

    const res = await patch({ upstreamApiKey: 'sk-stray' }, 1);

    expect(res.status).toBe(400);
    expect(mockedUpdateApiKey).not.toHaveBeenCalled();
    expect(mockedClearApiKeyBorrow).not.toHaveBeenCalled();
  });
});

describe('POST+PATCH /admin/api-keys - upstream key trim', () => {
  function makeApp() {
    const app = new Hono();
    app.route('/', adminApiKeys);
    return app;
  }

  it('trims surrounding whitespace from upstreamApiKey on create', async () => {
    mockedCreateApiKey.mockResolvedValue({ record: existingKey, plainText: 'usr_sk_new' } as never);

    const res = await makeApp().request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'dedicated', name: 'K', providerId: 2, upstreamApiKey: ' sk-abc \n' }),
    });

    expect(res.status).toBe(201);
    // 粘贴带入的不可见空白会让上游拒鉴权(password 框肉眼不可见)——
    // 「更换上游密钥后无法使用」的根因,入口必须 trim。
    expect(mockedCreateApiKey).toHaveBeenCalledWith(
      expect.objectContaining({ upstreamApiKey: 'sk-abc' }),
    );
  });

  it('trims surrounding whitespace from upstreamApiKey on update', async () => {
    const dedicated = { ...existingKey, mode: 'dedicated', providerId: 2 };
    mockedGetApiKeyById.mockResolvedValue(dedicated as never);
    mockedUpdateApiKey.mockResolvedValue();
    mockedClearApiKeyBorrow.mockResolvedValue();

    const res = await makeApp().request('/1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'K', upstreamApiKey: ' sk-new ' }),
    });

    expect(res.status).toBe(200);
    expect(mockedUpdateApiKey).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ upstreamApiKey: 'sk-new' }),
    );
  });

  it('rejects a whitespace-only upstreamApiKey on update with 400', async () => {
    const dedicated = { ...existingKey, mode: 'dedicated', providerId: 2 };
    mockedGetApiKeyById.mockResolvedValue(dedicated as never);

    const res = await makeApp().request('/1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'K', upstreamApiKey: '   ' }),
    });

    expect(res.status).toBe(400);
    expect(mockedUpdateApiKey).not.toHaveBeenCalled();
  });
});

describe('POST /admin/api-keys/:id/borrow - upstream borrow', () => {
  function makeApp() {
    const app = new Hono();
    app.route('/', adminApiKeys);
    return app;
  }

  const dedicatedKey = {
    ...existingKey,
    id: 7,
    mode: 'dedicated',
    userId: null,
    providerId: 2,
    upstreamApiKeyEnc: 'sk-original',
    borrow: null,
  };

  function request(body: unknown, id = 7) {
    return makeApp().request(`/${id}/borrow`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  it('rejects non-dedicated keys with 400', async () => {
    mockedGetApiKeyById.mockResolvedValue(existingKey as never);
    const res = await request({ sourceKeyId: 9 }, 1);
    expect(res.status).toBe(400);
    expect(mockedSetApiKeyBorrow).not.toHaveBeenCalled();
  });

  it('rejects borrowing from itself', async () => {
    mockedGetApiKeyById.mockResolvedValue(dedicatedKey as never);
    const res = await request({ sourceKeyId: 7 });
    expect(res.status).toBe(400);
    expect(mockedGetSnapshot).not.toHaveBeenCalled();
  });

  it('rejects when the source key does not exist or is not dedicated', async () => {
    mockedGetApiKeyById.mockResolvedValue(dedicatedKey as never);
    mockedGetSnapshot.mockResolvedValue(null);
    const res = await request({ sourceKeyId: 404 });
    expect(res.status).toBe(404);
    expect(mockedSetApiKeyBorrow).not.toHaveBeenCalled();
  });

  it('rejects when the source key has no usable credential', async () => {
    mockedGetApiKeyById.mockResolvedValue(dedicatedKey as never);
    mockedGetSnapshot.mockResolvedValue({
      providerId: null,
      upstreamApiKey: null,
    });
    const res = await request({ sourceKeyId: 9 });
    expect(res.status).toBe(400);
    expect(mockedSetApiKeyBorrow).not.toHaveBeenCalled();
  });

  it('copies the source key ORIGINAL credential (borrow state of the source is never consulted)', async () => {
    mockedGetApiKeyById.mockResolvedValue(dedicatedKey as never);
    mockedGetSnapshot.mockResolvedValue({
      providerId: 2, // 与目标密钥同服务商（跨服务商场景见下方专项用例）
      upstreamApiKey: 'sk-src-original',
    });

    const res = await request({ sourceKeyId: 9, note: '  从张三借用  ' });

    expect(res.status).toBe(200);
    expect(mockedSetApiKeyBorrow).toHaveBeenCalledWith(7, {
      borrowedUpstreamKey: 'sk-src-original',
      borrowedProviderId: 2,
      borrowStartAt: null,
      borrowExpiresAt: null,
      borrowNote: '从张三借用',
      borrowMode: 'passthrough',
      borrowedFromKeyId: 9,
    });
  });

  it('rejects a CROSS-provider source without an explicit allowCrossProvider flag', async () => {
    mockedGetApiKeyById.mockResolvedValue(dedicatedKey as never); // 绑 provider 2
    mockedGetSnapshot.mockResolvedValue({
      providerId: 3, // 来源绑的是另一家
      upstreamApiKey: 'sk-src',
    });

    const res = await request({ sourceKeyId: 9 });

    expect(res.status).toBe(400);
    const body = await res.json();
    // 面向管理员的文案：给操作路径（勾选开关 / 改手动方式），不带 API 字段名
    expect(body.error).toContain('另一家服务商');
    expect(body.error).toContain('手动指定服务商');
    expect(mockedSetApiKeyBorrow).not.toHaveBeenCalled();
  });

  it('allows a cross-provider source when allowCrossProvider is explicitly true', async () => {
    mockedGetApiKeyById.mockResolvedValue(dedicatedKey as never); // 绑 provider 2
    mockedGetSnapshot.mockResolvedValue({
      providerId: 3,
      upstreamApiKey: 'sk-src',
    });

    const res = await request({ sourceKeyId: 9, allowCrossProvider: true });

    expect(res.status).toBe(200);
    expect(mockedSetApiKeyBorrow).toHaveBeenCalledWith(
      7,
      expect.objectContaining({ borrowedUpstreamKey: 'sk-src', borrowedProviderId: 3, borrowMode: 'passthrough', borrowedFromKeyId: 9 }),
    );
  });

  it('rejects manual borrow missing providerId (key alone is not a source)', async () => {
    mockedGetApiKeyById.mockResolvedValue(dedicatedKey as never);
    const res = await request({ upstreamApiKey: 'sk-x' });
    expect(res.status).toBe(400);
    expect(mockedSetApiKeyBorrow).not.toHaveBeenCalled();
  });

  it('uses the provider DEFAULT key when upstreamApiKey is omitted', async () => {
    mockedGetApiKeyById.mockResolvedValue(dedicatedKey as never);
    mockedProviderExists.mockResolvedValue(true);
    mockedGetProviderDefaultKey.mockResolvedValue('sk-provider-default');

    const res = await request({ providerId: 2 });

    expect(res.status).toBe(200);
    expect(mockedGetProviderDefaultKey).toHaveBeenCalledWith(2);
    expect(mockedSetApiKeyBorrow).toHaveBeenCalledWith(
      7,
      expect.objectContaining({ borrowedUpstreamKey: 'sk-provider-default', borrowedProviderId: 2, borrowMode: 'provider', borrowedFromKeyId: null }),
    );
  });

  it('rejects an omitted key when the provider has no default key configured', async () => {
    mockedGetApiKeyById.mockResolvedValue(dedicatedKey as never);
    mockedProviderExists.mockResolvedValue(true);
    mockedGetProviderDefaultKey.mockResolvedValue(null);

    const res = await request({ providerId: 2 });

    expect(res.status).toBe(400);
    expect(mockedSetApiKeyBorrow).not.toHaveBeenCalled();
  });

  it('rejects manual borrow with a non-existent provider', async () => {
    mockedGetApiKeyById.mockResolvedValue(dedicatedKey as never);
    mockedProviderExists.mockResolvedValue(false);
    const res = await request({ providerId: 99, upstreamApiKey: 'sk-x' });
    expect(res.status).toBe(404);
    expect(mockedSetApiKeyBorrow).not.toHaveBeenCalled();
  });

  it('rejects when no source is specified at all', async () => {
    mockedGetApiKeyById.mockResolvedValue(dedicatedKey as never);
    const res = await request({});
    expect(res.status).toBe(400);
  });

  it('rejects an expiry at or before now', async () => {
    mockedGetApiKeyById.mockResolvedValue(dedicatedKey as never);
    mockedProviderExists.mockResolvedValue(true);
    const res = await request({
      providerId: 2,
      upstreamApiKey: 'sk-x',
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    expect(res.status).toBe(400);
    expect(mockedSetApiKeyBorrow).not.toHaveBeenCalled();
  });

  it('accepts manual borrow with a future expiry and passes it through', async () => {
    mockedGetApiKeyById.mockResolvedValue(dedicatedKey as never);
    mockedProviderExists.mockResolvedValue(true);
    const exp = new Date(Date.now() + 86_400_000);

    const res = await request({ providerId: 2, upstreamApiKey: 'sk-x', expiresAt: exp.toISOString() });

    expect(res.status).toBe(200);
    const called = mockedSetApiKeyBorrow.mock.calls[0];
    expect(called?.[1].borrowedUpstreamKey).toBe('sk-x');
    expect(called?.[1].borrowedProviderId).toBe(2);
    expect(called?.[1].borrowStartAt).toBeNull();
    // 手动指定 → 走 Provider 管线（模型路由 + 协议转换）
    expect(called?.[1].borrowMode).toBe('provider');
    // toEqual 按值比较 Date，跨时区安全
    expect(called?.[1].borrowExpiresAt).toEqual(exp);
  });

  it('normalizes a past start time to immediate (null) instead of rejecting', async () => {
    // 用户从填写到提交存在时间差：刚选的「现在」几分钟后提交就成了过去时刻，
    // 拒绝对用户不合理；过去的开始时刻语义上等价于立即开始。
    mockedGetApiKeyById.mockResolvedValue(dedicatedKey as never);
    mockedProviderExists.mockResolvedValue(true);

    const res = await request({
      providerId: 2,
      upstreamApiKey: 'sk-x',
      startAt: new Date(Date.now() - 86_400_000).toISOString(),
    });

    expect(res.status).toBe(200);
    expect(mockedSetApiKeyBorrow).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ borrowStartAt: null }),
    );
  });

  it('rejects an expiry at or before the start time', async () => {
    mockedGetApiKeyById.mockResolvedValue(dedicatedKey as never);
    mockedProviderExists.mockResolvedValue(true);

    const res = await request({
      providerId: 2,
      upstreamApiKey: 'sk-x',
      startAt: new Date(Date.now() + 7_200_000).toISOString(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });

    expect(res.status).toBe(400);
    expect(mockedSetApiKeyBorrow).not.toHaveBeenCalled();
  });

  it('accepts a pre-set borrow with a future start time and passes it through', async () => {
    mockedGetApiKeyById.mockResolvedValue(dedicatedKey as never);
    mockedProviderExists.mockResolvedValue(true);
    const start = new Date(Date.now() + 3_600_000);
    const exp = new Date(Date.now() + 86_400_000);

    const res = await request({
      providerId: 2,
      upstreamApiKey: 'sk-x',
      startAt: start.toISOString(),
      expiresAt: exp.toISOString(),
    });

    expect(res.status).toBe(200);
    const called = mockedSetApiKeyBorrow.mock.calls[0];
    expect(called?.[1].borrowStartAt).toEqual(start);
    expect(called?.[1].borrowExpiresAt).toEqual(exp);
  });
});

describe('DELETE /admin/api-keys/:id/borrow - manual restore', () => {
  function makeApp() {
    const app = new Hono();
    app.route('/', adminApiKeys);
    return app;
  }

  it('clears the borrow and returns the updated key (idempotent success)', async () => {
    mockedGetApiKeyById.mockResolvedValue({
      ...existingKey,
      id: 7,
      mode: 'dedicated',
      providerId: 2,
    } as never);

    const res = await makeApp().request('/7/borrow', { method: 'DELETE' });

    expect(res.status).toBe(200);
    expect(mockedClearApiKeyBorrow).toHaveBeenCalledWith(7);
  });

  it('rejects non-dedicated keys with 400', async () => {
    mockedGetApiKeyById.mockResolvedValue(existingKey as never);

    const res = await makeApp().request('/1/borrow', { method: 'DELETE' });

    expect(res.status).toBe(400);
    expect(mockedClearApiKeyBorrow).not.toHaveBeenCalled();
  });
});

describe('POST /admin/api-keys/:id/upstream-key — 密钥登录用户自助轮换上游凭证', () => {
  // 真实部署 authMiddleware 先填充 c.get('auth')；scopedViewerOwnsKey 对
  // user 逐 key 归属判定（key.userId === auth.userId），admin/无 auth 恒过。
  // group_admin 在 adminAuthMiddleware 层即被白名单拒（pattern 规则
  // roles:['user']），到不了本路由。
  function makeApp(auth?: Record<string, unknown>) {
    const app = new Hono();
    if (auth) {
      app.use('*', async (c, next) => {
        c.set('auth', auth as never);
        return next();
      });
    }
    app.route('/', adminApiKeys);
    return app;
  }

  const ownDedicated = {
    ...existingKey,
    id: 7,
    mode: 'dedicated',
    userId: 10,
    providerId: 2,
    upstreamApiKeyEnc: 'sk-original',
    borrow: null,
  };
  const userAuth = { mode: 'admin', adminRole: 'user', userId: 10 };

  function post(body: unknown, id: number | string = 7, auth?: Record<string, unknown>) {
    return makeApp(auth).request(`/${id}/upstream-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  it('归属自己的 dedicated key → 200：先清借调再写新凭证（换绑即解除），明文不回显', async () => {
    mockedGetApiKeyById.mockResolvedValue(ownDedicated as never);
    mockedClearApiKeyBorrow.mockResolvedValue();
    mockedUpdateApiKey.mockResolvedValue();

    const res = await post({ upstreamApiKey: ' sk-new ' }, 7, userAuth);

    expect(res.status).toBe(200);
    // trim 后写入；清借调在写凭证之前（同管理员 PATCH 口径）
    expect(mockedClearApiKeyBorrow).toHaveBeenCalledWith(7);
    expect(mockedUpdateApiKey).toHaveBeenCalledWith(7, { upstreamApiKey: 'sk-new' });
    expect(mockedClearApiKeyBorrow.mock.invocationCallOrder[0]).toBeLessThan(
      mockedUpdateApiKey.mock.invocationCallOrder[0],
    );
    const body = await res.json();
    expect(body.data.success).toBe(true);
    expect(JSON.stringify(body)).not.toContain('sk-new');
    expect(mockLogger.warn).toHaveBeenCalled();
  });

  it('别人的 key（user 越权）→ 404 不透露存在性，不动库', async () => {
    mockedGetApiKeyById.mockResolvedValue({ ...ownDedicated, userId: 99 } as never);

    const res = await post({ upstreamApiKey: 'sk-new' }, 7, userAuth);

    expect(res.status).toBe(404);
    expect(mockedClearApiKeyBorrow).not.toHaveBeenCalled();
    expect(mockedUpdateApiKey).not.toHaveBeenCalled();
  });

  it('无主 dedicated key（userId=null）对 user 同样 404', async () => {
    mockedGetApiKeyById.mockResolvedValue({ ...ownDedicated, userId: null } as never);

    const res = await post({ upstreamApiKey: 'sk-new' }, 7, userAuth);

    expect(res.status).toBe(404);
    expect(mockedUpdateApiKey).not.toHaveBeenCalled();
  });

  it('非 dedicated 模式 → 400', async () => {
    mockedGetApiKeyById.mockResolvedValue({ ...existingKey, mode: 'user', userId: 10 } as never);

    const res = await post({ upstreamApiKey: 'sk-new' }, 1, userAuth);

    expect(res.status).toBe(400);
    expect(mockedUpdateApiKey).not.toHaveBeenCalled();
    expect(mockedClearApiKeyBorrow).not.toHaveBeenCalled();
  });

  it('凭证空/纯空白 → 400；key 不存在 → 404；非法 id → 400', async () => {
    mockedGetApiKeyById.mockResolvedValue(ownDedicated as never);
    expect((await post({ upstreamApiKey: '   ' }, 7, userAuth)).status).toBe(400);
    expect((await post({}, 7, userAuth)).status).toBe(400);

    mockedGetApiKeyById.mockResolvedValue(null as never);
    expect((await post({ upstreamApiKey: 'sk' }, 999, userAuth)).status).toBe(404);

    expect((await post({ upstreamApiKey: 'sk' }, 'abc', userAuth)).status).toBe(400);
    expect(mockedUpdateApiKey).not.toHaveBeenCalled();
  });

  it('管理员/无 auth 上下文（非受限查看者）→ 恒过归属检查，正常轮换', async () => {
    mockedGetApiKeyById.mockResolvedValue({ ...ownDedicated, userId: null } as never);
    mockedClearApiKeyBorrow.mockResolvedValue();
    mockedUpdateApiKey.mockResolvedValue();

    const res = await post({ upstreamApiKey: 'sk-admin-rotated' }, 7);

    expect(res.status).toBe(200);
    expect(mockedUpdateApiKey).toHaveBeenCalledWith(7, { upstreamApiKey: 'sk-admin-rotated' });
  });
});

describe('POST /admin/api-keys/:id/regenerate - 防误改两步闸（先撤销才能重新生成）', () => {
  function makeApp() {
    const app = new Hono();
    app.route('/', adminApiKeys);
    return app;
  }

  const generated = { plainText: 'usr_sk_newsecret', secret: 'usr_sk_newsecret', prefix: 'usr_sk_newsec' };

  it('rejects an active key with 400 and does not touch the secret', async () => {
    mockedGetApiKeyById.mockResolvedValue({ ...existingKey, status: 'active' } as never);

    const res = await makeApp().request('/1/regenerate', { method: 'POST' });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain('请先撤销');
    expect(mockedGenerateApiKey).not.toHaveBeenCalled();
    expect(mockedRegenerateApiKey).not.toHaveBeenCalled();
  });

  it('rejects quota_exceeded keys too — only revoked keys qualify', async () => {
    mockedGetApiKeyById.mockResolvedValue({ ...existingKey, status: 'quota_exceeded' } as never);

    const res = await makeApp().request('/1/regenerate', { method: 'POST' });

    expect(res.status).toBe(400);
    expect(mockedRegenerateApiKey).not.toHaveBeenCalled();
  });

  it('returns 404 for a missing key', async () => {
    mockedGetApiKeyById.mockResolvedValue(null as never);

    const res = await makeApp().request('/999/regenerate', { method: 'POST' });

    expect(res.status).toBe(404);
  });

  it('regenerates a revoked key: new secret by mode, status active, plaintext once', async () => {
    const revoked = { ...existingKey, status: 'revoked' as const };
    mockedGetApiKeyById
      .mockResolvedValueOnce(revoked as never)
      .mockResolvedValueOnce({ ...revoked, status: 'active', keyPrefix: generated.prefix } as never);
    mockedGenerateApiKey.mockReturnValue(generated);
    mockedRegenerateApiKey.mockResolvedValue(1);

    const res = await makeApp().request('/1/regenerate', { method: 'POST' });

    expect(res.status).toBe(200);
    // 按原 mode 生成（前缀 usr_sk_/app_sk_/adm_sk_/ded_sk_ 不变）
    expect(mockedGenerateApiKey).toHaveBeenCalledWith('user');
    // 未过期/永不过期 → 保留原 expiresAt（clearExpiry=false）
    expect(mockedRegenerateApiKey).toHaveBeenCalledWith(1, generated, false);
    const body = await res.json();
    // 明文只在本次响应出现一次（与创建端点同口径）
    expect(body.data.plainText).toBe('usr_sk_newsecret');
    expect(body.data.status).toBe('active');
  });

  it('returns 409 when a concurrent regenerate won the race (0 rows affected)', async () => {
    // 读检查时仍是 revoked，但条件更新影响 0 行 = 写入窗口内被并发 regenerate
    // 抢先（状态已变回 active）。必须拒绝，否则本次返回的明文一落地就失效。
    mockedGetApiKeyById.mockResolvedValue({ ...existingKey, status: 'revoked' } as never);
    mockedGenerateApiKey.mockReturnValue(generated);
    mockedRegenerateApiKey.mockResolvedValue(0);

    const res = await makeApp().request('/1/regenerate', { method: 'POST' });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toContain('密钥状态已变化');
  });

  it('clears an already-expired expiresAt so the new key is not born dead', async () => {
    mockedGetApiKeyById.mockResolvedValue({
      ...existingKey,
      status: 'revoked',
      expiresAt: new Date(Date.now() - 86_400_000),
    } as never);
    mockedGenerateApiKey.mockReturnValue(generated);
    mockedRegenerateApiKey.mockResolvedValue(1);

    const res = await makeApp().request('/1/regenerate', { method: 'POST' });

    expect(res.status).toBe(200);
    expect(mockedRegenerateApiKey).toHaveBeenCalledWith(1, generated, true);
  });

  it('keeps a future expiresAt untouched (clearExpiry=false)', async () => {
    mockedGetApiKeyById.mockResolvedValue({
      ...existingKey,
      status: 'revoked',
      expiresAt: new Date(Date.now() + 86_400_000),
    } as never);
    mockedGenerateApiKey.mockReturnValue(generated);
    mockedRegenerateApiKey.mockResolvedValue(1);

    const res = await makeApp().request('/1/regenerate', { method: 'POST' });

    expect(res.status).toBe(200);
    expect(mockedRegenerateApiKey).toHaveBeenCalledWith(1, generated, false);
  });
});
