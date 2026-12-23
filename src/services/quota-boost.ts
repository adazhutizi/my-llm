import { getRedis } from '../redis/index.js';
import { getConfig } from '../config/index.js';
import { createLogger } from '../utils/logger.js';
import {
  invalidateRateLimitConfig,
  type CachedRateLimitRow,
} from './quota-cache.js';
import type { QuotaTargetType } from './quota.js';

// ── 临时额度（quota boost，2026-12）────────────────────────────────────────
// 管理员为某实体临时提高日/月 Token 上限：不改动 rate_limits 原行（原有额度
// 保留），配置只存 Redis（刻意不落库——Redis 数据丢失即临时额度消失、配额
// 回落原值，fail 方向是收紧不是放宽），生效窗口以**北京自然天**为粒度。
//
// 生效机制：getRateLimitConfig（services/quota.ts）在 DB 查询后合并临时额度
// ——预检、响应后禁用、自动恢复、解封 409 诊断、限流全部经该单一注入点，
// 下游零改动自动生效。设置/解除时 invalidate ratelimit:cfg 缓存即刻生效。
// 概览批量端点（GET /admin/quotas/overview）刻意不合并：监控视角按固定额度
// 显示超载信号，临时宽限不掩盖异常。
//
// 生命周期：Redis key TTL = 截止时刻 + 24h（截止后短暂可见「已过期」供展示，
// 随后自动清理——无定时器、无清理任务）。到期配额自然回落原值。

/** 懒初始化 logger（顶层 createLogger 会在 loadConfig 前的测试环境炸，同 model-policy 坑）。 */
let logger: ReturnType<typeof createLogger> | null = null;
function log(): ReturnType<typeof createLogger> {
  if (!logger) logger = createLogger('quota-boost');
  return logger;
}

export interface QuotaBoostConfig {
  /** 临时日额度；null = 不覆盖日额度（仍按原值）。 */
  dailyTokens: number | null;
  /** 临时月额度；null = 不覆盖月额度（仍按原值）。 */
  monthlyTokens: number | null;
  /** 生效开始（ISO，北京自然日 00:00）；null = 创建即生效。 */
  startAt: string | null;
  /** 生效截止（ISO，北京自然日 24:00 = 次日 00:00）。必填——临时额度必须有期限。 */
  expiresAt: string;
  note: string | null;
  createdAt: string;
}

export type QuotaBoostStatus = 'active' | 'scheduled' | 'expired';

const BJ_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
// 生效开始侧的 1s 容差：窗口边界请求的亚秒抖动不该影响「立即生效」判定
//（同 services/borrow.ts 的 isBorrowActive 哲学）。截止侧刻意严格。
const START_TOLERANCE_MS = 1_000;
// 截止后 key 保留时长：供「已过期」状态短暂可见（配额已回落），随后自动清理。
const BOOST_TAIL_MS = DAY_MS;

// ── 北京自然日边界 ─────────────────────────────────────────────────────────

function parseDateStr(dateStr: string): { y: number; m: number; d: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return { y, m: mo, d };
}

/** 'YYYY-MM-DD'（按北京时区理解）→ 该自然日 00:00 的 UTC 时刻。非法输入返 null。 */
export function beijingDayStart(dateStr: string): Date | null {
  const p = parseDateStr(dateStr);
  if (!p) return null;
  return new Date(Date.UTC(p.y, p.m - 1, p.d) - BJ_OFFSET_MS);
}

/** 'YYYY-MM-DD' → 该自然日 24:00（次日 00:00）的 UTC 时刻。非法输入返 null。 */
export function beijingDayEnd(dateStr: string): Date | null {
  const start = beijingDayStart(dateStr);
  return start ? new Date(start.getTime() + DAY_MS) : null;
}

/**
 * 归一/校验生效窗口（路由入参处理）：
 * - startAt 空 → null（立即生效）；已是今天/过去 → 归 null（「选了今天再填写
 *   其他字段几分钟后提交」不该被拒，同借调 startAt 归一语义）；
 * - startAt 在未来 → 北京当日 00:00（预约生效）；
 * - expiresAt → 北京当日 24:00；须晚于 now 且晚于 startAt。
 */
export function normalizeBoostWindow(
  startAt: string | null | undefined,
  expiresAt: string,
  now: Date = new Date(),
): { ok: true; start: Date | null; end: Date } | { ok: false; error: string } {
  const end = beijingDayEnd(expiresAt);
  if (!end) return { ok: false, error: '截止日期格式须为 YYYY-MM-DD' };
  if (end.getTime() <= now.getTime()) {
    return { ok: false, error: '截止日期必须晚于今天' };
  }

  let start: Date | null = null;
  if (startAt && startAt.trim()) {
    const s = beijingDayStart(startAt);
    if (!s) return { ok: false, error: '开始日期格式须为 YYYY-MM-DD' };
    if (s.getTime() > now.getTime()) start = s; // 已过/今天的开始日 → 立即生效
  }

  if (start && start.getTime() >= end.getTime()) {
    return { ok: false, error: '开始日期必须早于截止日期' };
  }
  return { ok: true, start, end };
}

// ── 生效判定（纯函数，单一真相源）─────────────────────────────────────────

export function isBoostActive(boost: QuotaBoostConfig, now: Date = new Date()): boolean {
  const t = now.getTime();
  const start = boost.startAt ? new Date(boost.startAt).getTime() : -Infinity;
  const end = new Date(boost.expiresAt).getTime();
  return t >= start - START_TOLERANCE_MS && t < end;
}

export function boostStatus(boost: QuotaBoostConfig, now: Date = new Date()): QuotaBoostStatus {
  if (isBoostActive(boost, now)) return 'active';
  return now.getTime() >= new Date(boost.expiresAt).getTime() ? 'expired' : 'scheduled';
}

/**
 * 合并临时额度到 rate_limits 行（getRateLimitConfig 的注入点调用）：
 * - boost 缺失 / 未到开始 / 已过期 / 只覆盖其一 → 未覆盖字段保持原值；
 * - 无 base 行但 boost 生效 → 合成行（rpm/qps 用与「无行 fallback」相同的
 *   默认值 60/10，限流行为不变）。
 */
export function applyBoostToRow(
  base: CachedRateLimitRow | null,
  boost: QuotaBoostConfig | null,
  type: QuotaTargetType,
  id: number,
  now: Date = new Date(),
): CachedRateLimitRow | null {
  if (!boost || !isBoostActive(boost, now)) return base;
  const dailyTokens = boost.dailyTokens ?? base?.dailyTokens ?? null;
  const monthlyTokens = boost.monthlyTokens ?? base?.monthlyTokens ?? null;
  if (base) {
    return { ...base, dailyTokens, monthlyTokens };
  }
  return {
    id: 0,
    targetType: type,
    targetId: id,
    rpm: 60,
    qps: 10,
    dailyTokens,
    monthlyTokens,
  };
}

// ── Redis CRUD ─────────────────────────────────────────────────────────────

// 前缀手拼（不用 ioredis keyPrefix——不作用于 Lua 内 redis.call，且与限流/
// 配额缓存同一约定），所有网关服务共享一个 namespace。
function prefixed(key: string): string {
  return `${getConfig().redis.keyPrefix}${key}`;
}

export function quotaBoostKey(type: QuotaTargetType, id: number): string {
  return `quotaboost:${type}:${id}`;
}

/**
 * 读取临时额度。fail-open 双层：Redis 不可达 → null（按原额度执行，方向
 * 收紧）；JSON 畸形 → null + warn（坏数据不能放大额度，同 model-policy 哲学）。
 */
export async function getQuotaBoost(type: QuotaTargetType, id: number): Promise<QuotaBoostConfig | null> {
  let raw: string | null;
  try {
    raw = await getRedis().get(prefixed(quotaBoostKey(type, id)));
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    if (typeof obj.expiresAt !== 'string') return null;
    return {
      dailyTokens: typeof obj.dailyTokens === 'number' ? obj.dailyTokens : null,
      monthlyTokens: typeof obj.monthlyTokens === 'number' ? obj.monthlyTokens : null,
      startAt: typeof obj.startAt === 'string' ? obj.startAt : null,
      expiresAt: obj.expiresAt,
      note: typeof obj.note === 'string' ? obj.note : null,
      createdAt: typeof obj.createdAt === 'string' ? obj.createdAt : new Date().toISOString(),
    };
  } catch {
    log().warn({ type, id }, 'quota boost JSON malformed, falling back to base limit');
    return null;
  }
}

/**
 * 写入/覆盖临时额度（覆盖语义——再次设置即替换整份配置）。TTL = 截止 + 24h。
 * 写后 invalidate ratelimit:cfg 缓存，执行链路即刻按新额度走（不等 5s TTL）。
 * Redis 错误向上抛（管理写操作须感知失败），不吞。
 */
export async function setQuotaBoost(
  type: QuotaTargetType,
  id: number,
  cfg: QuotaBoostConfig,
): Promise<void> {
  const ttlMs = new Date(cfg.expiresAt).getTime() + BOOST_TAIL_MS - Date.now();
  const ttlSec = Math.max(60, Math.ceil(ttlMs / 1000));
  await getRedis().set(prefixed(quotaBoostKey(type, id)), JSON.stringify(cfg), 'EX', ttlSec);
  await invalidateRateLimitConfig(type, id);
}

/**
 * 手动解除临时额度（幂等：key 不存在也成功）。同样 invalidate 缓存。
 */
export async function clearQuotaBoost(type: QuotaTargetType, id: number): Promise<boolean> {
  const n = await getRedis().del(prefixed(quotaBoostKey(type, id)));
  await invalidateRateLimitConfig(type, id);
  return n > 0;
}
