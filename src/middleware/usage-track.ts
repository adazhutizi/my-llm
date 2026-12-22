import { Context, Next } from 'hono';
import { sql } from 'drizzle-orm';
import { getDb } from '../db/index.js';
import { usageRecords } from '../db/schema.js';
import { getLogger } from '../utils/logger.js';
import type { AuthContext } from './auth.js';
import {
  buildQuotaChecks,
  checkQuota,
  setTargetStatus,
} from '../services/quota.js';
import { incrementQuotaCache } from '../services/quota-cache.js';

export interface UsageData {
  model: string;
  provider: string;
  promptTokens: number;
  completionTokens: number;
  // Anthropic prompt-cache breakdown (optional: OpenAI/embeddings/images paths
  // don't set them → trackUsage treats undefined as 0). promptTokens is the
  // non-cached input; cache* hold the cache hit/write tokens.
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  // 生图请求的张数（images 路由记请求的 n，默认 1；按张计费消费）。
  // 非图片路径不设 → 记 0。
  imageCount?: number;
  isError: boolean;
}

/**
 * Persist usage data into the hourly-aggregated usage_records table.
 * Exported so streaming handlers can call it directly when the
 * middleware post-response phase has already resolved.
 */
export async function trackUsage(
  c: Context,
  usage: UsageData
): Promise<void> {
  const auth = c.get('auth') as AuthContext | undefined;
  if (!auth) return;

  const db = getDb();

  const hourStart = new Date();
  hourStart.setMinutes(0, 0, 0);

  // totalTokens folds in cache so SUM(total_tokens) — what the quota check reads
  // — reflects real consumption. For OpenAI cacheRead/cacheCreation are 0 and
  // promptTokens already includes cached, so this stays correct there too.
  const cacheReadTokens = usage.cacheReadTokens ?? 0;
  const cacheCreationTokens = usage.cacheCreationTokens ?? 0;

  await db
    .insert(usageRecords)
    .values({
      recordTime: hourStart,
      apiKeyId: auth.keyId,
      appId: auth.appId ?? null,
      userId: auth.userId ?? null,
      model: usage.model,
      provider: usage.provider,
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      cacheReadTokens,
      cacheCreationTokens,
      imageCount: usage.imageCount ?? 0,
      totalTokens: usage.promptTokens + usage.completionTokens + cacheReadTokens + cacheCreationTokens,
      requestCount: 1,
      errorCount: usage.isError ? 1 : 0,
    })
    .onDuplicateKeyUpdate({
      set: {
        promptTokens: sql`prompt_tokens + VALUES(prompt_tokens)`,
        completionTokens: sql`completion_tokens + VALUES(completion_tokens)`,
        cacheReadTokens: sql`cache_read_tokens + VALUES(cache_read_tokens)`,
        cacheCreationTokens: sql`cache_creation_tokens + VALUES(cache_creation_tokens)`,
        imageCount: sql`image_count + VALUES(image_count)`,
        totalTokens: sql`total_tokens + VALUES(total_tokens)`,
        requestCount: sql`request_count + 1`,
        errorCount: sql`error_count + VALUES(error_count)`,
      },
    });
}

async function checkAndDisableIfQuotaExceeded(auth: AuthContext): Promise<void> {
  // sumTokensUsed() (called inside checkQuota) already reflects THIS request:
  // trackUsage() ran above and was awaited, so the persisted usage includes the
  // current request's tokens. checkQuota does NOT add them again — that would
  // double-count and disable targets early.
  //
  // Checks run in parallel (each target's checkQuota is an independent
  // config read + up to two aggregate queries — serial await tripled the
  // post-response latency for 3-target keys), but the disable decision walks
  // the results in order so the priority (app → user → api_key) matches the
  // previous serial loop: still "disable only the first exceeded target".
  const checks = buildQuotaChecks(auth);
  const results = await Promise.all(
    checks.map(async (check) => ({ check, ...(await checkQuota(check)) })),
  );

  for (const { check, over, reason } of results) {
    if (over) {
      await setTargetStatus(check.type, check.id, 'quota_exceeded');
      getLogger().warn({ check, reason }, 'Quota exceeded, target disabled');
      break; // Only disable the first (highest-priority) exceeded target
    }
  }
}

/**
 * Persist usage AND run post-usage quota enforcement (optimistic cache
 * increment + auto-disable on exceed). Single entry point shared by the
 * middleware post-response phase and streaming handlers' post-stream
 * callbacks.
 *
 * Streaming handlers deliberately leave `usage` unset when they return the
 * streaming Response — usageTrackMiddleware has already resumed and skipped
 * by then, so the stream-end callback must run enforcement itself. Before
 * this helper existed, every streaming path (dedicated proxy, passthrough,
 * the three LLM routes) called trackUsage alone: usage_records accumulated
 * fine (dashboards showed 150% of quota) but status=quota_exceeded was NEVER
 * written for streaming traffic. Combined with quotaCheckMiddleware skipping
 * dedicated keys entirely (request body format is unknown), dedicated
 * streaming requests bypassed quota enforcement altogether — they could keep
 * calling at 150% of quota.
 *
 * Failure isolation: trackUsage errors propagate to the caller (the request
 * log the caller persists right after stays skipped, same as before). The
 * cache increment and the disable check are best-effort — caught and logged
 * here so a quota-enforcement hiccup cannot drop the caller's request log.
 */
export async function trackUsageAndEnforceQuota(
  c: Context,
  usage: UsageData
): Promise<void> {
  const auth = c.get('auth') as AuthContext | undefined;
  if (!auth) return;

  await trackUsage(c, usage);

  // Optimistically update cache with actual usage (includes cache tokens so the
  // fast quota pre-check matches the DB-backed disable decision).
  const totalTokens =
    usage.promptTokens +
    usage.completionTokens +
    (usage.cacheReadTokens ?? 0) +
    (usage.cacheCreationTokens ?? 0);
  try {
    await incrementQuotaCache(`quota:api_key:${auth.keyId}`, totalTokens);
    if (auth.userId != null) {
      await incrementQuotaCache(`quota:user:${auth.userId}`, totalTokens);
    }
    if (auth.appId != null) {
      await incrementQuotaCache(`quota:app:${auth.appId}`, totalTokens);
    }
    // Per-key model bucket (virtual model id, same vocabulary as body.model —
    // see trackUsage). Incremented unconditionally: the Lua script is a no-op
    // on absent keys, so this costs nothing unless the precheck seeded the
    // bucket (i.e. this key has a per-model limit on this model).
    await incrementQuotaCache(
      `quota:api_key:${auth.keyId}:model:${usage.model}`,
      totalTokens,
    );
  } catch (err) {
    getLogger().error({ err }, 'Failed to increment quota cache');
  }

  // Check and auto-disable if any target exceeded quota
  try {
    await checkAndDisableIfQuotaExceeded(auth);
  } catch (err) {
    getLogger().error({ err }, 'Failed to enforce quota after usage tracking');
  }
}

export async function usageTrackMiddleware(c: Context, next: Next) {
  await next();

  const usage = c.get('usage') as UsageData | undefined;
  if (!usage) return;

  try {
    await trackUsageAndEnforceQuota(c, usage);
  } catch (err) {
    getLogger().error({ err }, 'Failed to track usage');
  }
}
