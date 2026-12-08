import { describe, it, expect } from 'vitest';
// 直接 import 真实 repo 模块（顶层只定义 alias 与函数，getDb 不调用不初始化），
// 测可见窗口纯函数的口径矩阵——route 测试 mock 掉了整个模块，测不到这里。
import {
  isBorrowRequestVisible,
  BORROW_REQUEST_CANCELLED_VISIBLE_MS,
  BORROW_REQUEST_SETTLED_VISIBLE_MS,
} from '../src/db/repositories/borrow-requests.js';

const DAY = 86_400_000;

describe('isBorrowRequestVisible（申请列表可见窗口）', () => {
  const now = new Date('2026-12-08T12:00:00Z');
  const farPast = new Date(now.getTime() - 90 * DAY);
  const future = new Date(now.getTime() + 10 * DAY);

  it('pending 永远可见（双方有待办），无论多久之前创建', () => {
    expect(isBorrowRequestVisible('pending', farPast, null, future, now)).toBe(true);
  });

  it('approved 且借期未过：可见（有「提前归还/收回」入口）', () => {
    expect(isBorrowRequestVisible('approved', farPast, farPast, future, now)).toBe(true);
  });

  it('cancelled：以撤销时刻（handledAt）为基准，最多显示 15 分钟', () => {
    // created 很久之前、撤销刚刚发生 → 仍可见（基准是撤销时刻而非创建时刻）
    const cancelledJustNow = new Date(now.getTime() - 2 * 60_000);
    expect(isBorrowRequestVisible('cancelled', farPast, cancelledJustNow, future, now)).toBe(true);
    // 撤销后 14 分钟可见、16 分钟消失
    const m14 = new Date(now.getTime() - (BORROW_REQUEST_CANCELLED_VISIBLE_MS - 60_000));
    const m16 = new Date(now.getTime() - (BORROW_REQUEST_CANCELLED_VISIBLE_MS + 60_000));
    expect(isBorrowRequestVisible('cancelled', farPast, m14, future, now)).toBe(true);
    expect(isBorrowRequestVisible('cancelled', farPast, m16, future, now)).toBe(false);
  });

  it('rejected/terminated：以处理时刻（handledAt）为基准显示 1 天', () => {
    for (const status of ['rejected', 'terminated'] as const) {
      const h23 = new Date(now.getTime() - (BORROW_REQUEST_SETTLED_VISIBLE_MS - 3_600_000));
      const h25 = new Date(now.getTime() - (BORROW_REQUEST_SETTLED_VISIBLE_MS + 3_600_000));
      expect(isBorrowRequestVisible(status, farPast, h23, future, now)).toBe(true);
      expect(isBorrowRequestVisible(status, farPast, h25, future, now)).toBe(false);
    }
  });

  it('approved 借期已过：以过期时刻（expiresAt）为基准显示 1 天', () => {
    const expired23h = new Date(now.getTime() - (BORROW_REQUEST_SETTLED_VISIBLE_MS - 3_600_000));
    const expired25h = new Date(now.getTime() - (BORROW_REQUEST_SETTLED_VISIBLE_MS + 3_600_000));
    expect(isBorrowRequestVisible('approved', farPast, farPast, expired23h, now)).toBe(true);
    expect(isBorrowRequestVisible('approved', farPast, farPast, expired25h, now)).toBe(false);
  });

  it('窗口基准是终结时刻而非创建时刻：创建很久后才被拒绝，1 天内仍可见', () => {
    // 按 created_at 算窗口会在处理前就过期——对方永远看不到被拒结果
    const rejectedJustNow = new Date(now.getTime() - 60_000);
    expect(isBorrowRequestVisible('rejected', farPast, rejectedJustNow, future, now)).toBe(true);
  });

  it('handledAt 缺失时防御性回退 createdAt（理论不发生：transition 恒写）', () => {
    const createdJustNow = new Date(now.getTime() - 60_000);
    expect(isBorrowRequestVisible('cancelled', createdJustNow, null, future, now)).toBe(true);
  });
});
