import { describe, it, expect, vi, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';

// createUser 的查回契约：username 已允许重名，插入后必须走 $returningId()
// 拿本次 autoincrement id 再按 id 查回——不能按 username 查（重名时拿到旧行）。
// 本文件钉死该路径，防止将来改回按 username 查回。

const insertChain = {
  values: vi.fn().mockReturnThis(),
  $returningId: vi.fn(),
};

const selectChain = {
  from: vi.fn().mockReturnThis(),
  where: vi.fn().mockReturnThis(),
  limit: vi.fn(),
};

const mockDb = {
  insert: vi.fn().mockReturnValue(insertChain),
  select: vi.fn().mockReturnValue(selectChain),
};

vi.mock('../src/db/index.js', () => ({
  getDb: () => mockDb,
}));

import { createUser } from '../src/db/repositories/users.js';
import { users } from '../src/db/schema.js';

describe('createUser（username 可重名）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    insertChain.values.mockReturnThis();
    selectChain.from.mockReturnThis();
    selectChain.where.mockReturnThis();
  });

  it('走 $returningId() 取本次插入 id，再按 id 查回（不按 username）', async () => {
    const insertedRow = {
      id: 42,
      username: 'Alice',
      identifier: 'user-42',
      status: 'active',
      groupId: null,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
    insertChain.$returningId.mockResolvedValue([{ id: 42 }] as never);
    selectChain.limit.mockResolvedValue([insertedRow] as never);

    const result = await createUser({ username: 'Alice', identifier: 'user-42' });

    expect(result).toEqual(insertedRow);
    // 关键不变量：插入后用 $returningId 拿 id（按 username 查回在重名场景
    // 会返回旧行）。
    expect(insertChain.$returningId).toHaveBeenCalledOnce();
    expect(selectChain.where).toHaveBeenCalledWith(eq(users.id, 42));
    // 查回条件不含 username。
    const whereArg = selectChain.where.mock.calls[0][0];
    expect(String((whereArg as { queryChunks?: unknown[] }).queryChunks)).not.toContain('username');
  });

  it('$returningId() 无 id 时返回 null 而非抛错', async () => {
    insertChain.$returningId.mockResolvedValue([] as never);

    const result = await createUser({ username: 'Alice', identifier: 'user-42' });

    expect(result).toBeNull();
    expect(selectChain.limit).not.toHaveBeenCalled();
  });
});
