import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MySqlDialect } from 'drizzle-orm/mysql-core';
import type { SQL } from 'drizzle-orm';

// 仓储层测试：仿 reports.test.ts 的 thenable chain mock（drizzle 构建器链式
// 且 thenable，await 在任一环节 resolve）。钉死：
// - mysql2 DECIMAL 字符串聚合 → Number、NULL token 列 → 0（红线）；
// - MAX(created_at) UTC 字面量字符串 → ISO（带 Z）；
// - isRegistered 由 virtual_models.model_id 集合判定；
// - cleanup 三表删除顺序：request_details（子查询依赖 request_logs 仍在）
//   → request_logs → usage_records；affectedRows 取 [ResultSetHeader] 元组首元素。

interface FluentChain {
  from: ReturnType<typeof vi.fn>;
  where: ReturnType<typeof vi.fn>;
  groupBy: ReturnType<typeof vi.fn>;
  orderBy: ReturnType<typeof vi.fn>;
  then: (resolve: (v: unknown) => unknown) => unknown;
}

function createFluentMock(finalResult: unknown): FluentChain {
  const chain = {} as FluentChain;
  for (const method of ['from', 'where', 'groupBy', 'orderBy'] as (keyof FluentChain)[]) {
    chain[method] = vi.fn().mockReturnValue(chain) as never;
  }
  chain.then = ((resolve: (v: unknown) => unknown) => resolve(finalResult)) as never;
  return chain;
}

/** delete() 的 thenable 链：`.where(cond)` 可 await（resolve finalResult）。 */
function createDeleteChain(finalResult: unknown) {
  return {
    where: vi.fn().mockReturnThis(),
    then: (resolve: (v: unknown) => unknown) => resolve(finalResult),
  };
}

const mockSelect = vi.fn();
const mockTransaction = vi.fn();
const mockDb = { select: mockSelect, transaction: mockTransaction };

vi.mock('../src/db/index.js', () => ({
  getDb: () => mockDb,
}));

import { listModelRecords, cleanupModelRecords } from '../src/db/repositories/model-records.js';
import { requestDetails, requestLogs, usageRecords } from '../src/db/schema.js';

/** Wire one select call to resolve finalResult; returns the chain for assertions. */
function setupSelect(finalResult: unknown) {
  const chain = createFluentMock(finalResult);
  mockSelect.mockReturnValueOnce(chain);
  return chain;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('listModelRecords', () => {
  it('四查询组合映射：覆盖索引聚合行 + PK 点查时间 + usage token + 登记标记', async () => {
    // Q1（covering index）：GROUP BY 聚合行——COUNT 是 number、MAX(id) 经
    // mysql2 可能返 DECIMAL 字符串。
    setupSelect([
      { model: 'gpt-4o', requestCount: 120, lastId: '1001' },
      { model: 'gpt-4o-mimi', requestCount: '3', lastId: 42 },
    ]);
    // Q2（PK IN 点查）：drizzle 把 datetime 列映射为 Date。
    setupSelect([
      { id: 1001, createdAt: new Date('2026-12-01T08:30:00Z') },
      { id: 42, createdAt: new Date('2026-11-20T01:02:03Z') },
    ]);
    // Q3（usage_records 小时聚合）：SUM 返 DECIMAL 字符串；gpt-4o-mimi 未记
    // 账（失败请求未记账的 model 落列表但 token 记 0）。
    setupSelect([{ model: 'gpt-4o', totalTokens: '1500' }]);
    // Q4：virtual_models 登记名单（只登记 gpt-4o）。
    setupSelect([{ modelId: 'gpt-4o' }]);

    const rows = await listModelRecords();

    expect(rows).toEqual([
      {
        model: 'gpt-4o',
        requestCount: 120,
        totalTokens: 1500,
        lastSeenAt: '2026-12-01T08:30:00.000Z',
        isRegistered: true,
      },
      {
        model: 'gpt-4o-mimi',
        requestCount: 3,
        totalTokens: 0, // usage_records 无此 model → 0
        lastSeenAt: '2026-11-20T01:02:03.000Z',
        isRegistered: false, // 不在 virtual_models → 未登记（填错名）
      },
    ]);
  });

  it('Q1 走 MAX(id)（索引内），token 汇总为 usage_records 单列 SUM——不在明细表回表聚合', async () => {
    setupSelect([{ model: 'gpt-4o', requestCount: 1, lastId: 7 }]);
    setupSelect([{ id: 7, createdAt: new Date('2026-12-01T00:00:00Z') }]);
    setupSelect([{ model: 'gpt-4o', totalTokens: 1 }]);
    setupSelect([{ modelId: 'gpt-4o' }]);

    await listModelRecords();

    // Q1 的 select shape：COUNT(*) + MAX(`id`)，绝无 SUM(token 四列)。
    const q1Shape = mockSelect.mock.calls[0][0] as Record<string, unknown>;
    const q1Sql = new MySqlDialect().sqlToQuery(q1Shape.lastId as SQL).sql;
    expect(q1Sql).toContain('MAX(`request_logs`.`id`)');
    expect(Object.keys(q1Shape).join(',')).not.toContain('totalTokens');
    // Q3 的 select shape：单列 COALESCE(SUM(`total_tokens`))，外层兜 0。
    const q3Shape = mockSelect.mock.calls[2][0] as Record<string, unknown>;
    const q3Sql = new MySqlDialect().sqlToQuery(q3Shape.totalTokens as SQL).sql;
    expect(q3Sql).toContain('COALESCE(SUM(`usage_records`.`total_tokens`), 0)');
    expect(q3Sql).not.toContain('prompt_tokens');
  });

  it('空表短路：Q1 无行时不再发后续查询', async () => {
    setupSelect([]);

    const rows = await listModelRecords();

    expect(rows).toEqual([]);
    expect(mockSelect).toHaveBeenCalledTimes(1);
  });
});

describe('cleanupModelRecords', () => {
  it('单事务内按 details→logs→usage 顺序删除，affectedRows 取元组首元素', async () => {
    const tx = {
      select: vi.fn().mockReturnValue(createFluentMock([])), // request_id 子查询
      delete: vi
        .fn()
        .mockImplementationOnce(() => createDeleteChain([{ affectedRows: 7 }, []])) // details（元组形态，真实 drizzle）
        .mockImplementationOnce(() => createDeleteChain([{ affectedRows: 7 }, []])) // logs
        .mockImplementationOnce(() => createDeleteChain({ affectedRows: 2 })), // usage（对象形态兜底也兼容）
    };
    mockTransaction.mockImplementationOnce(async (fn: (tx: unknown) => Promise<unknown>) => fn(tx));

    const result = await cleanupModelRecords(['gpt-4o-mimi']);

    expect(result).toEqual({ requestLogs: 7, requestDetails: 7, usageRecords: 2 });
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    // 三次 delete 的表对象顺序：details 先于 logs（子查询依赖），usage 最后。
    // drizzle 的 delete(table) 只接收表一个参数，条件在链上 .where() 传入。
    expect(tx.delete).toHaveBeenNthCalledWith(1, requestDetails);
    expect(tx.delete).toHaveBeenNthCalledWith(2, requestLogs);
    expect(tx.delete).toHaveBeenNthCalledWith(3, usageRecords);
  });

  it('空名称目标（\'\'）不走 IN 而走 REGEXP 空白匹配（NO PAD collation 下 IN (\'\') 匹配不到纯空格行）', async () => {
    const tx = {
      select: vi.fn().mockReturnValue(createFluentMock([])),
      delete: vi.fn().mockImplementation(() => createDeleteChain([{ affectedRows: 1 }, []])),
    };
    mockTransaction.mockImplementationOnce(async (fn: (tx: unknown) => Promise<unknown>) => fn(tx));

    await cleanupModelRecords(['', 'gpt-4o-mimi']);

    // logs 是第二次 delete：where 条件应为 (IN (?) OR REGEXP)，IN 值参数化。
    const logsChain = tx.delete.mock.results[1]!.value as ReturnType<typeof createDeleteChain>;
    const cond = logsChain.where.mock.calls[0][0] as SQL;
    const compiled = new MySqlDialect().sqlToQuery(cond);
    expect(compiled.sql).toContain('REGEXP');
    expect(compiled.sql).toContain('^[[:space:]]*$');
    expect(compiled.sql).toContain(' OR ');
    expect(compiled.params).toContain('gpt-4o-mimi');
  });

  it('纯空名称目标只生成 REGEXP 条件（无 IN）', async () => {
    const tx = {
      select: vi.fn().mockReturnValue(createFluentMock([])),
      delete: vi.fn().mockImplementation(() => createDeleteChain([{ affectedRows: 1 }, []])),
    };
    mockTransaction.mockImplementationOnce(async (fn: (tx: unknown) => Promise<unknown>) => fn(tx));

    await cleanupModelRecords(['']);

    const logsChain = tx.delete.mock.results[1]!.value as ReturnType<typeof createDeleteChain>;
    const condSql = new MySqlDialect().sqlToQuery(logsChain.where.mock.calls[0][0] as SQL).sql;
    expect(condSql).toContain('REGEXP');
    expect(condSql).not.toContain('in (');
  });
});
