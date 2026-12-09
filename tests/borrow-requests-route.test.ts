import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

// ── 模块 mock ─────────────────────────────────────────────────────────────
// 路由逻辑测试：repo 层全部 mock（borrow-requests repo + 复用的 api-keys
// borrow 函数），services/borrow 的纯函数用真实实现（无副作用）。
vi.mock('../src/db/repositories/borrow-requests.js', () => ({
  getBorrowRequestById: vi.fn(),
  listBorrowRequestsForUser: vi.fn(),
  listBorrowTargets: vi.fn(),
  createBorrowRequest: vi.fn(),
  countPendingByRequester: vi.fn(),
  hasPendingDuplicate: vi.fn(),
  transitionBorrowRequestStatus: vi.fn(),
}));

vi.mock('../src/db/repositories/api-keys.js', () => ({
  getApiKeyById: vi.fn(),
  getDedicatedCredentialSnapshot: vi.fn(),
  setApiKeyBorrow: vi.fn(),
  clearApiKeyBorrow: vi.fn(),
}));

import { adminBorrowRequests } from '../src/routes/admin/borrow-requests.js';
import type { AuthContext } from '../src/middleware/auth.js';
import {
  getBorrowRequestById,
  listBorrowRequestsForUser,
  listBorrowTargets,
  createBorrowRequest,
  countPendingByRequester,
  hasPendingDuplicate,
  transitionBorrowRequestStatus,
} from '../src/db/repositories/borrow-requests.js';
import {
  getApiKeyById,
  getDedicatedCredentialSnapshot,
  setApiKeyBorrow,
  clearApiKeyBorrow,
} from '../src/db/repositories/api-keys.js';
import type { BorrowRequestView } from '../src/db/repositories/borrow-requests.js';

const mockedGetRequest = vi.mocked(getBorrowRequestById);
const mockedListForUser = vi.mocked(listBorrowRequestsForUser);
const mockedListTargets = vi.mocked(listBorrowTargets);
const mockedCreate = vi.mocked(createBorrowRequest);
const mockedCountPending = vi.mocked(countPendingByRequester);
const mockedHasDup = vi.mocked(hasPendingDuplicate);
const mockedTransition = vi.mocked(transitionBorrowRequestStatus);
const mockedGetKey = vi.mocked(getApiKeyById);
const mockedSnapshot = vi.mocked(getDedicatedCredentialSnapshot);
const mockedSetBorrow = vi.mocked(setApiKeyBorrow);
const mockedClearBorrow = vi.mocked(clearApiKeyBorrow);

// ── 测试数据 ───────────────────────────────────────────────────────────────

/** 密钥登录用户（role='user'，userId=1 张三）的 auth 上下文。 */
const userAuth = {
  mode: 'admin' as const,
  keyId: 0,
  adminRole: 'user' as const,
  adminUsername: '张三',
  userId: 1,
};

function makeApp(auth: Partial<AuthContext> = userAuth) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth', { ...userAuth, ...auth } as AuthContext);
    await next();
  });
  app.route('/admin/borrow-requests', adminBorrowRequests);
  return app;
}

/** 申请者（张三，userId=1）的一对一密钥。 */
const myKey = {
  id: 101,
  mode: 'dedicated' as const,
  userId: 1,
  providerId: 5,
  name: '张三的一对一',
  status: 'active' as const,
};

/** 被借用方（李四，userId=2）的一对一密钥。 */
const theirKey = {
  id: 202,
  mode: 'dedicated' as const,
  userId: 2,
  providerId: 5,
  name: '李四的一对一',
  status: 'active' as const,
};

const future = new Date(Date.now() + 3_600_000);
const past = new Date(Date.now() - 3_600_000);

/** 按 id 分派 getApiKeyById 的 mock（行形状是路由用到的字段子集）。 */
function keyById(map: Record<number, unknown>) {
  mockedGetKey.mockImplementation(async (id: number) => ((map[id] ?? null) as never));
}

/** 张三向李四的 202 借的待处理申请（repo 返回形状）。 */
function pendingRequest(partial: Partial<BorrowRequestView> = {}): BorrowRequestView {
  return {
    id: 9,
    requesterUserId: 1,
    targetKeyId: 101,
    sourceKeyId: 202,
    status: 'pending',
    note: '借用一小时',
    replyNote: null,
    startAt: null,
    expiresAt: future,
    crossProvider: false,
    handledAt: null,
    handledBy: null,
    createdAt: new Date(),
    requester: { id: 1, username: '张三', identifier: 'zhang-san' },
    targetKey: { id: 101, name: '张三的一对一' },
    sourceKey: { id: 202, name: '李四的一对一', userId: 2 },
    ...partial,
  } as BorrowRequestView;
}

/** 李四（source 主人）的 auth 上下文（审批人视角）。 */
const ownerAuth = { ...userAuth, userId: 2, adminUsername: '李四' };

beforeEach(() => {
  vi.clearAllMocks();
  mockedListForUser.mockResolvedValue({ inbox: [], outbox: [] });
  mockedListTargets.mockResolvedValue([]);
  mockedCreate.mockResolvedValue(9);
  mockedCountPending.mockResolvedValue(0);
  mockedHasDup.mockResolvedValue(false);
  mockedTransition.mockResolvedValue(true);
  mockedGetRequest.mockResolvedValue(null);
  mockedGetKey.mockResolvedValue(null);
  mockedSetBorrow.mockResolvedValue(undefined);
  mockedClearBorrow.mockResolvedValue(undefined);
});

// ── A. 路由守卫 ─────────────────────────────────────────────────────────────

describe('路由守卫', () => {
  it('非 role=user 上下文（admin）→ 403', async () => {
    const res = await makeApp({ adminRole: 'admin', userId: undefined }).request(
      '/admin/borrow-requests',
    );
    expect(res.status).toBe(403);
  });

  it('group_admin → 403（roles 限定的端点不适用）', async () => {
    const res = await makeApp({ adminRole: 'group_admin', userId: undefined }).request(
      '/admin/borrow-requests',
    );
    expect(res.status).toBe(403);
  });
});

// ── B. GET 列表 / 目标 ──────────────────────────────────────────────────────

describe('GET / 与 GET /targets', () => {
  it('返回本人视角的 inbox/outbox', async () => {
    const res = await makeApp().request('/admin/borrow-requests');
    expect(res.status).toBe(200);
    expect(mockedListForUser).toHaveBeenCalledWith(1);
    const { data } = (await res.json()) as { data: unknown };
    expect(data).toEqual({ inbox: [], outbox: [] });
  });

  it('targets 透传 providerId 过滤', async () => {
    const res = await makeApp().request('/admin/borrow-requests/targets?providerId=5');
    expect(res.status).toBe(200);
    expect(mockedListTargets).toHaveBeenCalledWith(1, 5);
  });

  it('targets 无 providerId 时全量（同服务商过滤由前端做）', async () => {
    const res = await makeApp().request('/admin/borrow-requests/targets');
    expect(res.status).toBe(200);
    expect(mockedListTargets).toHaveBeenCalledWith(1, undefined);
  });
});

// ── C. POST /（发起申请）───────────────────────────────────────────────────

describe('POST /（发起借用申请）', () => {
  function post(body: Record<string, unknown>, auth = userAuth) {
    return makeApp(auth).request('/admin/borrow-requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  const validBody = {
    targetKeyId: 101,
    sourceKeyId: 202,
    expiresAt: future.toISOString(),
    note: '借用一小时',
  };

  it('target 非本人 → 404（不透露存在性）', async () => {
    keyById({ 101: { ...myKey, userId: 999 } });
    const res = await post(validBody);
    expect(res.status).toBe(404);
    expect(mockedCreate).not.toHaveBeenCalled();
  });

  it('target 非 dedicated → 404', async () => {
    keyById({ 101: { ...myKey, mode: 'user' } });
    const res = await post(validBody);
    expect(res.status).toBe(404);
  });

  it('source 不存在 → 404', async () => {
    keyById({ 101: myKey });
    const res = await post(validBody);
    expect(res.status).toBe(404);
  });

  it('source 无主（userId=null，管理员自建）→ 400 指引联系管理员', async () => {
    keyById({ 101: myKey, 202: { ...theirKey, userId: null } });
    const res = await post(validBody);
    expect(res.status).toBe(400);
    const { error } = (await res.json()) as { error: string };
    expect(error).toContain('管理员');
  });

  it('source 是自己 → 400', async () => {
    keyById({ 101: myKey, 202: { ...theirKey, userId: 1 } });
    const res = await post(validBody);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain('自己');
  });

  it('source 跨服务商：缺省 400，显式 allowCrossProvider=true 放行且标志落库', async () => {
    keyById({ 101: myKey, 202: { ...theirKey, providerId: 7 } });
    mockedGetRequest.mockResolvedValue(pendingRequest({ crossProvider: true }));
    // 缺省拒绝（防呆，同管理员借调）
    const res1 = await post(validBody);
    expect(res1.status).toBe(400);
    expect(((await res1.json()) as { error: string }).error).toContain('服务商');
    expect(mockedCreate).not.toHaveBeenCalled();
    // 显式确认后放行，crossProvider 随申请落库（approve 据此跳过快照校验）
    const res2 = await post({ ...validBody, allowCrossProvider: true });
    expect(res2.status).toBe(201);
    expect(mockedCreate).toHaveBeenCalledWith(expect.objectContaining({ crossProvider: true }));
  });

  it('expiresAt 缺失 / 已过 / 早于 startAt → 400', async () => {
    keyById({ 101: myKey, 202: theirKey });
    expect((await post({ ...validBody, expiresAt: undefined })).status).toBe(400);
    expect((await post({ ...validBody, expiresAt: past.toISOString() })).status).toBe(400);
    expect(
      (await post({ ...validBody, startAt: future.toISOString(), expiresAt: new Date(Date.now() + 1_800_000).toISOString() })).status,
    ).toBe(400);
    expect(mockedCreate).not.toHaveBeenCalled();
  });

  it('startAt 已过 → 归一化为 null（同意后立即开始）而非 400', async () => {
    // 用户从填写到提交的时间差：刚选的「现在」几分钟后提交就成了过去时刻，
    // 拒绝不合理；过去的开始时刻语义上等价于立即开始（approve 侧照传亦同）。
    keyById({ 101: myKey, 202: theirKey });
    mockedGetRequest.mockResolvedValue(pendingRequest());
    const res = await post({ ...validBody, startAt: past.toISOString() });
    expect(res.status).toBe(201);
    expect(mockedCreate).toHaveBeenCalledWith(
      expect.objectContaining({ startAt: null }),
    );
  });

  it('同一对密钥已有 pending 申请 → 400', async () => {
    keyById({ 101: myKey, 202: theirKey });
    mockedHasDup.mockResolvedValue(true);
    const res = await post(validBody);
    expect(res.status).toBe(400);
    expect(mockedCreate).not.toHaveBeenCalled();
  });

  it('待处理申请超过上限 → 400', async () => {
    keyById({ 101: myKey, 202: theirKey });
    mockedCountPending.mockResolvedValue(20);
    const res = await post(validBody);
    expect(res.status).toBe(400);
    expect(mockedCreate).not.toHaveBeenCalled();
  });

  it('合法申请 → 201，落库参数含时间窗与备注', async () => {
    keyById({ 101: myKey, 202: theirKey });
    mockedGetRequest.mockResolvedValue(pendingRequest());
    const startAt = new Date(Date.now() + 60_000);
    const res = await post({ ...validBody, startAt: startAt.toISOString() });
    expect(res.status).toBe(201);
    expect(mockedCreate).toHaveBeenCalledWith({
      requesterUserId: 1,
      targetKeyId: 101,
      sourceKeyId: 202,
      note: '借用一小时',
      startAt: expect.any(Date),
      expiresAt: expect.any(Date),
      crossProvider: false,
    });
  });
});

// ── D. POST /:id/approve（同意）────────────────────────────────────────────

describe('POST /:id/approve（来源密钥主人同意）', () => {
  function approve(auth = ownerAuth, body: Record<string, unknown> = {}) {
    return makeApp(auth).request('/admin/borrow-requests/9/approve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  it('审批人不是来源密钥主人 → 404（不透露存在性）', async () => {
    mockedGetRequest.mockResolvedValue(pendingRequest());
    // 张三（userId=1）试图同意「自己发给李四」的申请
    const res = await approve(userAuth);
    expect(res.status).toBe(404);
    expect(mockedSetBorrow).not.toHaveBeenCalled();
  });

  it('非 pending → 409', async () => {
    mockedGetRequest.mockResolvedValue(pendingRequest({ status: 'rejected' }));
    const res = await approve();
    expect(res.status).toBe(409);
  });

  it('申请到期时间已过 → 400（写进去也会被惰性恢复立刻清掉）', async () => {
    mockedGetRequest.mockResolvedValue(pendingRequest({ expiresAt: past }));
    const res = await approve();
    expect(res.status).toBe(400);
    expect(mockedSetBorrow).not.toHaveBeenCalled();
  });

  it('申请方 target 密钥已不可用 → 400', async () => {
    mockedGetRequest.mockResolvedValue(pendingRequest());
    keyById({ 202: theirKey }); // target 101 查不到
    const res = await approve();
    expect(res.status).toBe(400);
  });

  it('来源当前生效凭证跨服务商（正借调中）：未确认申请 400，已确认（crossProvider=true）放行', async () => {
    keyById({ 101: myKey, 202: theirKey });
    mockedSnapshot.mockResolvedValue({
      providerId: 5,
      upstreamApiKey: 'sk-b',
      // 来源自身借调中：生效凭证是别家（providerId=7）
      borrowedProviderId: 7,
      borrowedUpstreamKey: 'sk-other',
      borrowStartedAt: past,
      borrowExpiresAt: future,
    });
    // 申请方未确认跨服务商（申请时两把密钥同服务商，但来源此刻正借别家）
    mockedGetRequest.mockResolvedValueOnce(pendingRequest({ crossProvider: false }));
    const res1 = await approve();
    expect(res1.status).toBe(400);
    expect(mockedSetBorrow).not.toHaveBeenCalled();
    // 申请方发起时已显式确认跨服务商 → 放行，借出别家生效凭证
    mockedGetRequest.mockResolvedValueOnce(pendingRequest({ crossProvider: true }));
    const res2 = await approve();
    expect(res2.status).toBe(200);
    expect(mockedSetBorrow).toHaveBeenCalledWith(
      101,
      expect.objectContaining({ borrowedUpstreamKey: 'sk-other', borrowedProviderId: 7 }),
    );
  });

  it('同意 → 写入 passthrough 借调（时间窗=申请的，快照=来源当前生效凭证）', async () => {
    const req = pendingRequest({ startAt: future, note: '借用一小时' });
    mockedGetRequest.mockResolvedValueOnce(req).mockResolvedValueOnce({ ...req, status: 'approved' });
    keyById({ 101: myKey, 202: theirKey });
    mockedSnapshot.mockResolvedValue({
      providerId: 5,
      upstreamApiKey: 'sk-b-original',
      borrowedProviderId: null,
      borrowedUpstreamKey: null,
      borrowStartedAt: null,
      borrowExpiresAt: null,
    });
    const res = await approve(ownerAuth, { replyNote: ' 同意，省着点用 ' });
    expect(res.status).toBe(200);
    expect(mockedSetBorrow).toHaveBeenCalledWith(101, {
      borrowedUpstreamKey: 'sk-b-original',
      borrowedProviderId: 5,
      borrowStartAt: future,
      borrowExpiresAt: future,
      borrowNote: '借用一小时',
      borrowMode: 'passthrough',
      borrowedFromKeyId: 202,
    });
    expect(mockedTransition).toHaveBeenCalledWith(9, 'pending', 'approved', 2, '同意，省着点用');
  });

  it('来源自身借调中 → 借出它正在用的凭证（快照语义）', async () => {
    mockedGetRequest.mockResolvedValue(pendingRequest());
    keyById({ 101: myKey, 202: theirKey });
    mockedSnapshot.mockResolvedValue({
      providerId: 5,
      upstreamApiKey: 'sk-b-original',
      // 来源借调中且同服务商（providerId=5）
      borrowedProviderId: 5,
      borrowedUpstreamKey: 'sk-b-borrowing',
      borrowStartedAt: past,
      borrowExpiresAt: future,
    });
    const res = await approve();
    expect(res.status).toBe(200);
    expect(mockedSetBorrow).toHaveBeenCalledWith(
      101,
      expect.objectContaining({ borrowedUpstreamKey: 'sk-b-borrowing', borrowedProviderId: 5 }),
    );
  });

  it('并发竞争（transition 影响 0 行）→ 409', async () => {
    mockedGetRequest.mockResolvedValue(pendingRequest());
    keyById({ 101: myKey, 202: theirKey });
    mockedSnapshot.mockResolvedValue({
      providerId: 5,
      upstreamApiKey: 'sk-b',
      borrowedProviderId: null,
      borrowedUpstreamKey: null,
      borrowStartedAt: null,
      borrowExpiresAt: null,
    });
    mockedTransition.mockResolvedValue(false);
    const res = await approve();
    expect(res.status).toBe(409);
  });
});

// ── E. reject / cancel ──────────────────────────────────────────────────────

describe('POST /:id/reject 与 /:id/cancel', () => {
  it('非来源主人 reject → 404', async () => {
    mockedGetRequest.mockResolvedValue(pendingRequest());
    const res = await makeApp(userAuth).request('/admin/borrow-requests/9/reject', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(404);
  });

  it('来源主人 reject → rejected + 回复', async () => {
    mockedGetRequest
      .mockResolvedValueOnce(pendingRequest())
      .mockResolvedValueOnce(pendingRequest({ status: 'rejected' }));
    const res = await makeApp(ownerAuth).request('/admin/borrow-requests/9/reject', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ replyNote: '额度紧张' }),
    });
    expect(res.status).toBe(200);
    expect(mockedTransition).toHaveBeenCalledWith(9, 'pending', 'rejected', 2, '额度紧张');
    expect(mockedSetBorrow).not.toHaveBeenCalled();
  });

  it('非申请者 cancel → 404', async () => {
    mockedGetRequest.mockResolvedValue(pendingRequest());
    const res = await makeApp(ownerAuth).request('/admin/borrow-requests/9/cancel', {
      method: 'POST',
    });
    expect(res.status).toBe(404);
  });

  it('申请者 cancel 非 pending → 409；pending → cancelled', async () => {
    mockedGetRequest.mockResolvedValueOnce(pendingRequest({ status: 'approved' }));
    const res1 = await makeApp(userAuth).request('/admin/borrow-requests/9/cancel', {
      method: 'POST',
    });
    expect(res1.status).toBe(409);

    mockedGetRequest
      .mockResolvedValueOnce(pendingRequest())
      .mockResolvedValueOnce(pendingRequest({ status: 'cancelled' }));
    const res2 = await makeApp(userAuth).request('/admin/borrow-requests/9/cancel', {
      method: 'POST',
    });
    expect(res2.status).toBe(200);
    expect(mockedTransition).toHaveBeenCalledWith(9, 'pending', 'cancelled', 1);
  });
});

// ── F. POST /:id/terminate（提前结束）──────────────────────────────────────

describe('POST /:id/terminate（借出方收回 / 借入方归还）', () => {
  function terminate(auth = ownerAuth) {
    return makeApp(auth).request('/admin/borrow-requests/9/terminate', { method: 'POST' });
  }

  it('非参与方 → 404', async () => {
    mockedGetRequest.mockResolvedValue(pendingRequest({ status: 'approved' }));
    mockedGetKey.mockResolvedValue(null);
    const res = await makeApp({ ...userAuth, userId: 3 }).request(
      '/admin/borrow-requests/9/terminate',
      { method: 'POST' },
    );
    expect(res.status).toBe(404);
  });

  it('非 approved → 409', async () => {
    mockedGetRequest.mockResolvedValue(pendingRequest({ status: 'pending' }));
    const res = await terminate();
    expect(res.status).toBe(409);
  });

  it('借出方收回：借调仍挂在 source 上 → 清借调 + terminated', async () => {
    mockedGetRequest
      .mockResolvedValueOnce(pendingRequest({ status: 'approved' }))
      .mockResolvedValueOnce(pendingRequest({ status: 'terminated' }));
    // 第一次 getApiKeyById：terminate 内查 source（归属）；第二次：查 target（清借调）
    keyById({
      202: theirKey,
      101: { ...myKey, borrowedFromKeyId: 202, borrow: { active: true } },
    });
    const res = await terminate();
    expect(res.status).toBe(200);
    expect(mockedClearBorrow).toHaveBeenCalledWith(101);
    expect(mockedTransition).toHaveBeenCalledWith(9, 'approved', 'terminated', 2);
  });

  it('借调已被管理员覆盖（borrowedFromKeyId 指向别处）→ 不动现行借调，仅流转状态', async () => {
    mockedGetRequest
      .mockResolvedValueOnce(pendingRequest({ status: 'approved' }))
      .mockResolvedValueOnce(pendingRequest({ status: 'terminated' }));
    keyById({
      202: theirKey,
      101: { ...myKey, borrowedFromKeyId: 999, borrow: { active: true } },
    });
    const res = await terminate();
    expect(res.status).toBe(200);
    expect(mockedClearBorrow).not.toHaveBeenCalled();
    expect(mockedTransition).toHaveBeenCalled();
  });

  it('借入方（申请者）也可归还 → 清借调', async () => {
    mockedGetRequest
      .mockResolvedValueOnce(pendingRequest({ status: 'approved' }))
      .mockResolvedValueOnce(pendingRequest({ status: 'terminated' }));
    keyById({
      202: theirKey,
      101: { ...myKey, borrowedFromKeyId: 202, borrow: { active: true } },
    });
    const res = await terminate(userAuth);
    expect(res.status).toBe(200);
    expect(mockedClearBorrow).toHaveBeenCalledWith(101);
    expect(mockedTransition).toHaveBeenCalledWith(9, 'approved', 'terminated', 1);
  });
});
