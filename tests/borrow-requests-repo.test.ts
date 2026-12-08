import { describe, it, expect } from 'vitest';
// 直接 import 真实 repo 模块（顶层只定义 alias 与函数，getDb 不调用不初始化），
// 测可见窗口纯函数的口径矩阵——route 测试 mock 掉了整个模块，测不到这里。
import {
  isBorrowRequestVisible,
  BORROW_REQUEST_VISIBLE_DAYS,
} from '../src/db/repositories/borrow-requests.js';

const DAY = 86_400_000;

describe('isBorrowRequestVisible（申请列表可见窗口）', () => {
  const now = new Date('2026-12-08T12:00:00Z');

  it('pending 永远可见（双方有待办），无论多久之前创建', () => {
    expect(isBorrowRequestVisible('pending', new Date(now.getTime() - 90 * DAY), new Date(now.getTime() + DAY), now)).toBe(true);
  });

  it('approved 且借期未过：可见（有「提前归还/收回」入口）', () => {
    expect(isBorrowRequestVisible('approved', new Date(now.getTime() - 90 * DAY), new Date(now.getTime() + DAY), now)).toBe(true);
  });

  it('approved 但借期已过：视同已终结，按 30 天窗口', () => {
    const createdRecent = new Date(now.getTime() - 5 * DAY);
    const createdOld = new Date(now.getTime() - 40 * DAY);
    const expired = new Date(now.getTime() - DAY);
    expect(isBorrowRequestVisible('approved', createdRecent, expired, now)).toBe(true);
    expect(isBorrowRequestVisible('approved', createdOld, expired, now)).toBe(false);
  });

  it('已终结（rejected/cancelled/terminated）：近 30 天留痕可见，之后消失', () => {
    for (const status of ['rejected', 'cancelled', 'terminated'] as const) {
      const expiresAt = new Date(now.getTime() + 10 * DAY);
      expect(isBorrowRequestVisible(status, new Date(now.getTime() - (BORROW_REQUEST_VISIBLE_DAYS - 1) * DAY), expiresAt, now)).toBe(true);
      expect(isBorrowRequestVisible(status, new Date(now.getTime() - (BORROW_REQUEST_VISIBLE_DAYS + 1) * DAY), expiresAt, now)).toBe(false);
    }
  });

  it('窗口边界：恰好 30 天前创建仍可见（闭区间）', () => {
    const boundary = new Date(now.getTime() - BORROW_REQUEST_VISIBLE_DAYS * DAY);
    const expiresAt = new Date(now.getTime() + DAY);
    expect(isBorrowRequestVisible('cancelled', boundary, expiresAt, now)).toBe(true);
  });
});
