import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

// 路由层测试：mock 仓储层（listModelRecords / cleanupModelRecords），钉死
// 校验矩阵（数组形状/trim/去重/长度上限）、{data} 信封与参数透传。
// 权限不在路由内（/admin/* 链上的 adminAuthMiddleware 管），与其他 admin
// 路由测试同口径不挂中间件。

const mockList = vi.hoisted(() => vi.fn());
const mockCleanup = vi.hoisted(() => vi.fn());

vi.mock('../src/db/repositories/model-records.js', () => ({
  listModelRecords: mockList,
  cleanupModelRecords: mockCleanup,
}));

// getLogger() 在 logger 未初始化时抛错（测试环境无人 createLogger，见
// CLAUDE.md「懒初始化 logger 坑」）——路由的审计日志调用需要它，mock 掉。
const mockLogger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));
vi.mock('../src/utils/logger.js', () => ({
  createLogger: () => mockLogger,
  getLogger: () => mockLogger,
}));

import { adminSettings } from '../src/routes/admin/settings.js';

function makeApp() {
  const app = new Hono();
  app.route('/admin/settings', adminSettings);
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('GET /admin/settings/model-records', () => {
  it('返回 {data} 信封并透传仓储结果', async () => {
    mockList.mockResolvedValue([
      { model: 'gpt-4o-mimi', requestCount: 3, totalTokens: 0, lastSeenAt: '2026-12-01T00:00:00.000Z', isRegistered: false },
      { model: 'gpt-4o', requestCount: 100, totalTokens: 5000, lastSeenAt: '2026-12-02T00:00:00.000Z', isRegistered: true },
    ]);

    const res = await makeApp().request('/admin/settings/model-records');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toHaveLength(2);
    expect(body.data[0]).toMatchObject({ model: 'gpt-4o-mimi', isRegistered: false });
  });

  it('仓储抛错时 500', async () => {
    mockList.mockRejectedValue(new Error('db down'));
    const res = await makeApp().request('/admin/settings/model-records');
    expect(res.status).toBe(500);
  });
});

describe('POST /admin/settings/model-records/cleanup', () => {
  function post(models: unknown) {
    return makeApp().request('/admin/settings/model-records/cleanup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ models }),
    });
  }

  it('合法模型名透传仓储并返回 {data} 删除计数', async () => {
    mockCleanup.mockResolvedValue({ requestLogs: 7, requestDetails: 7, usageRecords: 2 });

    const res = await post(['gpt-4o-mimi']);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual({ requestLogs: 7, requestDetails: 7, usageRecords: 2 });
    expect(mockCleanup).toHaveBeenCalledWith(['gpt-4o-mimi']);
  });

  it('trim + 去重；空白名归一为空串保留（空名称是合法清理目标，删 DB 里 model 为空串/纯空格的脏数据行）', async () => {
    mockCleanup.mockResolvedValue({ requestLogs: 5, requestDetails: 5, usageRecords: 1 });

    const res = await post(['  gpt-4o-mimi  ', 'gpt-4o-mimi', '   ', '']);
    expect(res.status).toBe(200);
    expect(mockCleanup).toHaveBeenCalledWith(['gpt-4o-mimi', '']);
  });

  it('只清空名称（空串/纯空格）也放行', async () => {
    mockCleanup.mockResolvedValue({ requestLogs: 5, requestDetails: 5, usageRecords: 1 });

    const res = await post([' ']);
    expect(res.status).toBe(200);
    expect(mockCleanup).toHaveBeenCalledWith(['']);
  });

  it('校验矩阵：非数组 / 空数组 / 超长名 → 400', async () => {
    expect((await post('gpt-4o-mimi')).status).toBe(400);
    expect((await post(null)).status).toBe(400);
    expect((await post([])).status).toBe(400);
    expect((await post(['x'.repeat(101)])).status).toBe(400);
    expect(mockCleanup).not.toHaveBeenCalled();
  });

  it('超过 100 个模型名 → 400（防误触全量清理）', async () => {
    const res = await post(Array.from({ length: 101 }, (_, i) => `model-${i}`));
    expect(res.status).toBe(400);
    expect(mockCleanup).not.toHaveBeenCalled();
  });

  it('非法 JSON body → 400', async () => {
    const res = await makeApp().request('/admin/settings/model-records/cleanup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'not json',
    });
    expect(res.status).toBe(400);
  });

  it('仓储抛错时 500 且消息不外泄内部错误', async () => {
    mockCleanup.mockRejectedValue(new Error('db down'));
    const res = await post(['gpt-4o-mimi']);
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe('清理失败，请稍后重试');
  });
});
