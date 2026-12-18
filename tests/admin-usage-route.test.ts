import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

// Mock the repository
vi.mock('../src/db/repositories/usage.js', () => ({
  getUsageByAppUser: vi.fn(),
  getUsageByFeature: vi.fn(),
  getUsageOverview: vi.fn(),
  getUsageByKey: vi.fn(),
  getUsageByApp: vi.fn(),
  getUsageByUser: vi.fn(),
  getUsageByModel: vi.fn(),
  getUsageByUsers: vi.fn(),
  getUsageByUsersWithModels: vi.fn(),
  getUsageTrends: vi.fn(),
}));

import { adminUsage } from '../src/routes/admin/usage.js';
import { getUsageByAppUser, getUsageByFeature } from '../src/db/repositories/usage.js';

const mockedGetUsageByAppUser = vi.mocked(getUsageByAppUser);
const mockedGetUsageByFeature = vi.mocked(getUsageByFeature);

const defaultSummary = {
  totalPromptTokens: 0,
  totalCompletionTokens: 0,
  totalTokens: 0,
  totalRequests: 0,
};

describe('GET /admin/usage/by-app-user', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    app = new Hono();
    app.route('/', adminUsage);
  });

  it('should work without appId (all apps)', async () => {
    const mockResult = {
      data: [],
      summary: defaultSummary,
      total: 0,
      page: 1,
      pageSize: 20,
    };

    mockedGetUsageByAppUser.mockResolvedValue(mockResult);

    const res = await app.request('/by-app-user');

    expect(res.status).toBe(200);
    expect(mockedGetUsageByAppUser).toHaveBeenCalledWith({
      appId: undefined,
      featureId: undefined,
      search: undefined,
      startDate: undefined,
      endDate: undefined,
      page: undefined,
      pageSize: undefined,
    });
  });

  it('should return paginated usage data for app users', async () => {
    const mockResult = {
      data: [
        {
          appId: 1,
          appUserId: 'user_001',
          totalPromptTokens: 1000,
          totalCompletionTokens: 500,
          totalTokens: 1500,
          totalRequests: 10,
        },
        {
          appId: 1,
          appUserId: 'user_002',
          totalPromptTokens: 2000,
          totalCompletionTokens: 1000,
          totalTokens: 3000,
          totalRequests: 20,
        },
      ],
      summary: {
        totalPromptTokens: 3000,
        totalCompletionTokens: 1500,
        totalTokens: 4500,
        totalRequests: 30,
      },
      total: 2,
      page: 1,
      pageSize: 20,
    };

    mockedGetUsageByAppUser.mockResolvedValue(mockResult);

    const res = await app.request('/by-app-user?appId=1');

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      data: mockResult.data,
      summary: mockResult.summary,
      pagination: {
        page: 1,
        pageSize: 20,
        total: 2,
      },
    });
  });

  it('should pass date filters to the repository', async () => {
    const mockResult = {
      data: [],
      summary: defaultSummary,
      total: 0,
      page: 1,
      pageSize: 20,
    };

    mockedGetUsageByAppUser.mockResolvedValue(mockResult);

    const startDate = '2024-01-01T00:00:00.000Z';
    const endDate = '2024-12-31T23:59:59.999Z';

    const res = await app.request(
      `/by-app-user?appId=5&startDate=${startDate}&endDate=${endDate}`
    );

    expect(res.status).toBe(200);
    expect(mockedGetUsageByAppUser).toHaveBeenCalledWith({
      appId: 5,
      featureId: undefined,
      search: undefined,
      startDate: new Date(startDate),
      endDate: new Date(endDate),
      page: undefined,
      pageSize: undefined,
    });
  });

  it('should pass pagination parameters to the repository', async () => {
    const mockResult = {
      data: [],
      summary: defaultSummary,
      total: 50,
      page: 3,
      pageSize: 10,
    };

    mockedGetUsageByAppUser.mockResolvedValue(mockResult);

    const res = await app.request('/by-app-user?appId=1&page=3&pageSize=10');

    expect(res.status).toBe(200);
    expect(mockedGetUsageByAppUser).toHaveBeenCalledWith({
      appId: 1,
      featureId: undefined,
      search: undefined,
      startDate: undefined,
      endDate: undefined,
      page: 3,
      pageSize: 10,
    });

    const body = await res.json();
    expect(body.pagination).toEqual({
      page: 3,
      pageSize: 10,
      total: 50,
    });
  });

  it('should pass a trimmed search filter to the repository', async () => {
    const mockResult = {
      data: [],
      summary: defaultSummary,
      total: 0,
      page: 1,
      pageSize: 20,
    };

    mockedGetUsageByAppUser.mockResolvedValue(mockResult);

    const res = await app.request('/by-app-user?appId=1&search=alice');

    expect(res.status).toBe(200);
    expect(mockedGetUsageByAppUser).toHaveBeenCalledWith({
      appId: 1,
      featureId: undefined,
      search: 'alice',
      startDate: undefined,
      endDate: undefined,
      page: undefined,
      pageSize: undefined,
    });
  });

  it('should treat whitespace-only search as undefined', async () => {
    const mockResult = {
      data: [],
      summary: defaultSummary,
      total: 0,
      page: 1,
      pageSize: 20,
    };

    mockedGetUsageByAppUser.mockResolvedValue(mockResult);

    // "%20%20" decodes to two spaces, which trims to empty → undefined
    const res = await app.request('/by-app-user?search=%20%20');

    expect(res.status).toBe(200);
    expect(mockedGetUsageByAppUser).toHaveBeenCalledWith({
      appId: undefined,
      featureId: undefined,
      search: undefined,
      startDate: undefined,
      endDate: undefined,
      page: undefined,
      pageSize: undefined,
    });
  });

  it('should handle empty results', async () => {
    const mockResult = {
      data: [],
      summary: defaultSummary,
      total: 0,
      page: 1,
      pageSize: 20,
    };

    mockedGetUsageByAppUser.mockResolvedValue(mockResult);

    const res = await app.request('/by-app-user?appId=999');

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      data: [],
      summary: defaultSummary,
      pagination: {
        page: 1,
        pageSize: 20,
        total: 0,
      },
    });
  });

  it('should handle repository errors gracefully', async () => {
    mockedGetUsageByAppUser.mockRejectedValue(new Error('Database connection failed'));

    const res = await app.request('/by-app-user?appId=1');

    expect(res.status).toBe(500);
  });
});

describe('GET /admin/usage/by-feature', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    app = new Hono();
    app.route('/', adminUsage);
  });

  it('should call getUsageByFeature with defaults when no params', async () => {
    const mockResult = {
      data: [],
      summary: defaultSummary,
      total: 0,
      page: 1,
      pageSize: 20,
    };

    mockedGetUsageByFeature.mockResolvedValue(mockResult);

    const res = await app.request('/by-feature');

    expect(res.status).toBe(200);
    expect(mockedGetUsageByFeature).toHaveBeenCalledWith({
      appId: undefined,
      appUserId: undefined,
      search: undefined,
      startDate: undefined,
      endDate: undefined,
      page: undefined,
      pageSize: undefined,
    });
  });

  it('should pass appId, appUserId and search to the repository', async () => {
    const mockResult = {
      data: [],
      summary: defaultSummary,
      total: 0,
      page: 1,
      pageSize: 20,
    };

    mockedGetUsageByFeature.mockResolvedValue(mockResult);

    const res = await app.request('/by-feature?appId=2&appUserId=u1&search=chat');

    expect(res.status).toBe(200);
    expect(mockedGetUsageByFeature).toHaveBeenCalledWith({
      appId: 2,
      appUserId: 'u1',
      search: 'chat',
      startDate: undefined,
      endDate: undefined,
      page: undefined,
      pageSize: undefined,
    });
  });

  it('should return paginated feature usage', async () => {
    const mockResult = {
      data: [
        {
          appId: 1,
          featureId: 'chat',
          totalPromptTokens: 100,
          totalCompletionTokens: 50,
          totalTokens: 150,
          totalRequests: 5,
        },
      ],
      summary: {
        totalPromptTokens: 100,
        totalCompletionTokens: 50,
        totalTokens: 150,
        totalRequests: 5,
      },
      total: 1,
      page: 1,
      pageSize: 20,
    };

    mockedGetUsageByFeature.mockResolvedValue(mockResult);

    const res = await app.request('/by-feature?appId=1');

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.pagination).toEqual({
      page: 1,
      pageSize: 20,
      total: 1,
    });
  });
});

// ── identifier 过滤（外部系统对接，2026-12）──
// 外部只知道用户标识（identifier 是对外唯一锚点），统计端点与 userId 等价
// 接受 identifier：服务端精确换算 id；与 userId 互斥 400；找不到 → 0 哨兵
// （恒空，统计语义非 404）。
vi.mock('../src/db/repositories/users.js', () => ({
  getUserIdByIdentifier: vi.fn(),
}));

import { getUsageOverview, getUsageByUser, getUsageByModel, getUsageByUsers, getUsageByUsersWithModels } from '../src/db/repositories/usage.js';
import { getUserIdByIdentifier } from '../src/db/repositories/users.js';

const mockedGetUsageOverview = vi.mocked(getUsageOverview);
const mockedGetUsageByUser = vi.mocked(getUsageByUser);
const mockedGetUserIdByIdentifier = vi.mocked(getUserIdByIdentifier);

describe('identifier 过滤参数', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    app = new Hono();
    app.route('/', adminUsage);
  });

  it('overview?identifier= 换算成 userId 透传仓储', async () => {
    mockedGetUserIdByIdentifier.mockResolvedValue(7);
    mockedGetUsageOverview.mockResolvedValue({ totalTokens: '0' });

    const res = await app.request('/overview?identifier=0012259');

    expect(res.status).toBe(200);
    expect(mockedGetUserIdByIdentifier).toHaveBeenCalledWith('0012259');
    expect(mockedGetUsageOverview).toHaveBeenCalledWith(expect.objectContaining({ userId: 7 }));
  });

  it('identifier 不存在 → userId=0 哨兵（恒空结果，不 404）', async () => {
    mockedGetUserIdByIdentifier.mockResolvedValue(null);
    mockedGetUsageOverview.mockResolvedValue({ totalTokens: '0' });

    const res = await app.request('/overview?identifier=ghost');

    expect(res.status).toBe(200);
    expect(mockedGetUsageOverview).toHaveBeenCalledWith(expect.objectContaining({ userId: 0 }));
  });

  it('userId 与 identifier 同传 → 400', async () => {
    const res = await app.request('/overview?userId=1&identifier=0012259');
    expect(res.status).toBe(400);
    expect(mockedGetUsageOverview).not.toHaveBeenCalled();
  });

  it('by-user 接受 identifier（两者至少传一个）', async () => {
    mockedGetUserIdByIdentifier.mockResolvedValue(7);
    mockedGetUsageByUser.mockResolvedValue([]);

    const res = await app.request('/by-user?identifier=0012259');

    expect(res.status).toBe(200);
    expect(mockedGetUsageByUser).toHaveBeenCalledWith(7, expect.anything());
  });

  it('by-user 什么都不传仍 400', async () => {
    const res = await app.request('/by-user');
    expect(res.status).toBe(400);
  });

  it('纯空白 identifier 视为未传（by-user 仍 400）', async () => {
    const res = await app.request('/by-user?identifier=%20%20');
    expect(res.status).toBe(400);
    expect(mockedGetUserIdByIdentifier).not.toHaveBeenCalled();
  });
});

describe('POST body 查询（WAF 友好，2026-12）', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    app = new Hono();
    app.route('/', adminUsage);
  });

  it('POST /overview 用 JSON body 传过滤（identifier 换算）', async () => {
    mockedGetUserIdByIdentifier.mockResolvedValue(7);
    mockedGetUsageOverview.mockResolvedValue({ totalTokens: '0' });

    const res = await app.request('/overview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: '0012259', startDate: '2026-06-18T00:00:00.000Z' }),
    });

    expect(res.status).toBe(200);
    expect(mockedGetUsageOverview).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 7, startDate: new Date('2026-06-18T00:00:00.000Z') }),
    );
  });

  it('POST body 数值字段直接传 JSON number（String() 归一后解析）', async () => {
    mockedGetUsageByAppUser.mockResolvedValue({ data: [], summary: defaultSummary, total: 0, page: 1, pageSize: 5 });

    const res = await app.request('/by-app-user', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appId: 3, page: 2, pageSize: 5 }),
    });

    expect(res.status).toBe(200);
    expect(mockedGetUsageByAppUser).toHaveBeenCalledWith(expect.objectContaining({ appId: 3, page: 2, pageSize: 5 }));
  });

  it('POST body 非 JSON → 400（不静默按无过滤全表扫）', async () => {
    const res = await app.request('/overview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'not json',
    });
    expect(res.status).toBe(400);
    expect(mockedGetUsageOverview).not.toHaveBeenCalled();
  });

  it('POST userId 与 identifier 同传 → 400（互斥在 body 内同样生效）', async () => {
    const res = await app.request('/overview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 1, identifier: '0012259' }),
    });
    expect(res.status).toBe(400);
  });
});

describe('by-model 实体过滤（2026-12 补齐：usage scope 内按用户×模型聚合）', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    app = new Hono();
    app.route('/', adminUsage);
  });

  it('POST /by-model 传 identifier → 换算 userId 透传仓储', async () => {
    mockedGetUserIdByIdentifier.mockResolvedValue(7);
    vi.mocked(getUsageByModel).mockResolvedValue([]);

    const res = await app.request('/by-model', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: '0012259', startDate: '2026-06-18T00:00:00.000Z' }),
    });

    expect(res.status).toBe(200);
    expect(vi.mocked(getUsageByModel)).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 7, startDate: new Date('2026-06-18T00:00:00.000Z') }),
    );
  });

  it('by-model userId 与 identifier 同传 → 400', async () => {
    const res = await app.request('/by-model?userId=1&identifier=x');
    expect(res.status).toBe(400);
  });
});

describe('校验修复回归（2026-12 复查）', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    app = new Hono();
    app.route('/', adminUsage);
  });

  it('?userId=（空值）视为未传——不过滤而非恒空哨兵', async () => {
    mockedGetUsageOverview.mockResolvedValue({ totalTokens: '0' });
    const res = await app.request('/overview?userId=');
    expect(res.status).toBe(200);
    expect(mockedGetUsageOverview).toHaveBeenCalledWith(expect.objectContaining({ userId: undefined }));
  });

  it('?userId=&identifier=x 空值不算同传——identifier 正常生效', async () => {
    mockedGetUserIdByIdentifier.mockResolvedValue(7);
    mockedGetUsageOverview.mockResolvedValue({ totalTokens: '0' });
    const res = await app.request('/overview?userId=&identifier=0012259');
    expect(res.status).toBe(200);
    expect(mockedGetUsageOverview).toHaveBeenCalledWith(expect.objectContaining({ userId: 7 }));
  });
});

describe('by-users 批量工号查询（2026-12）', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    app = new Hono();
    app.route('/', adminUsage);
  });

  function row(identifier: string, userId: number, tokens: number) {
    return { userId, identifier, username: `用户${userId}`, totalTokens: tokens,
      totalPromptTokens: 0, totalCompletionTokens: 0, totalCacheReadTokens: 0,
      totalCacheCreationTokens: 0, totalRequests: 0, totalErrors: 0 };
  }

  it('POST identifiers 数组 → 按请求顺序返回 + missing 报告未命中工号', async () => {
    vi.mocked(getUsageByUsers).mockResolvedValue([
      row('002', 2, 200), row('001', 1, 100),
    ]);
    const res = await app.request('/by-users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifiers: ['001', '002', 'ghost'], startDate: '2026-06-01T00:00:00.000Z' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.map((r: { identifier: string }) => r.identifier)).toEqual(['001', '002']); // 请求序，非库序
    expect(body.missing).toEqual(['ghost']);
    expect(vi.mocked(getUsageByUsers)).toHaveBeenCalledWith(
      expect.objectContaining({ identifiers: ['001', '002', 'ghost'], startDate: new Date('2026-06-01T00:00:00.000Z') }),
    );
  });

  it('identifiers 与 userIds 同传 → 400；都缺 → 400；超 200 个 → 400', async () => {
    const post = async (payload: unknown) => app.request('/by-users', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    expect((await post({ identifiers: ['a'], userIds: [1] })).status).toBe(400);
    expect((await post({ startDate: '2026-06-01T00:00:00.000Z' })).status).toBe(400);
    expect((await post({ identifiers: Array.from({ length: 201 }, (_, i) => `u${i}`) })).status).toBe(400);
    expect(vi.mocked(getUsageByUsers)).not.toHaveBeenCalled();
  });

  it('GET 逗号分隔 + 重复参数均可；数组元素去重去空', async () => {
    vi.mocked(getUsageByUsers).mockResolvedValue([]);
    const res = await app.request('/by-users?identifiers=001,002&identifiers= 001 ,');
    expect(res.status).toBe(200);
    expect(vi.mocked(getUsageByUsers)).toHaveBeenCalledWith(expect.objectContaining({ identifiers: ['001', '002'] }));
  });
});

describe('by-users groupBy=model（多用户×模型细分）', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    app = new Hono();
    app.route('/', adminUsage);
  });

  function flat(identifier: string, userId: number, model: string | null, tokens: number) {
    return { userId, identifier, username: `u${userId}`, model,
      totalTokens: tokens, totalPromptTokens: 1, totalCompletionTokens: 1,
      totalCacheReadTokens: 0, totalCacheCreationTokens: 0, totalRequests: 1, totalErrors: 0 };
  }

  it('POST groupBy=model → 每用户总量=模型之和、models 降序、无用量用户 models 空、missing 报告', async () => {
    vi.mocked(getUsageByUsersWithModels).mockResolvedValue([
      flat('001', 1, 'glm-5.2', 300), flat('001', 1, 'glm-4.7', 100),
      flat('002', 2, null, 0), // 无任何用量的用户（LEFT JOIN model=null）
    ]);
    const res = await app.request('/by-users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifiers: ['001', '002', 'ghost'], groupBy: 'model', startDate: '2026-06-01T00:00:00.000Z' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.missing).toEqual(['ghost']);
    expect(body.data).toHaveLength(2);
    const [u1, u2] = body.data;
    expect(u1.identifier).toBe('001');
    expect(u1.totalTokens).toBe(400); // 300+100
    expect(u1.models.map((m: { model: string }) => m.model)).toEqual(['glm-5.2', 'glm-4.7']); // 降序
    expect(u2.identifier).toBe('002');
    expect(u2.totalTokens).toBe(0);
    expect(u2.models).toEqual([]); // 无用量：行在、models 空
  });

  it('不传 groupBy → 走原汇总路径（不触发模型细分查询）', async () => {
    vi.mocked(getUsageByUsers).mockResolvedValue([]);
    const res = await app.request('/by-users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifiers: ['001'] }),
    });
    expect(res.status).toBe(200);
    expect(vi.mocked(getUsageByUsersWithModels)).not.toHaveBeenCalled();
  });
});
