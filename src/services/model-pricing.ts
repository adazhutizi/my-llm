import { z } from 'zod';
import type pino from 'pino';
import { createLogger } from '../utils/logger.js';
import { getDb } from '../db/index.js';
import { virtualModels } from '../db/schema.js';

// ─────────────────────────────────────────────────────────────────────────────
// 虚拟模型计费价格 —— 领域逻辑单一真相源（存 virtual_models.pricing JSON）。
//
//   { "mode": "token",     "currency": "CNY", "input": 3, "output": 15, "cache": 0.3 }
//   { "mode": "per_image", "currency": "USD", "perImage": 0.04 }
//
// - token 模式：单价口径 = 每 100 万 tokens，分别乘
//   prompt(非缓存输入) / completion / (cache_read + cache_creation 合计)。
//   缓存是**单一单价**（用户决策）：OpenAI/DashScope 只有缓存读折扣、完全
//   准确；Claude 官方读写异价（写 1.25×/读 0.1× 输入），合并为近似，单价
//   由管理员权衡（通常填缓存读价，首轮大写入略低估）。
//   embedding 模型复用此模式，只填 input（其用量只有 prompt_tokens）。
// - per_image 模式：生图按张计费，乘 image_count（images 路由记请求的 n）。
// - currency 每模型独立（CNY|USD）；报表分币种小计、不做汇率折算，
//   故本模块所有金额都是**原币**，聚合端按 currency 分桶。
//
// 读取 fail-open（parseModelPricing 畸形 → null = 不计价 + warn，照
// model-policy：坏数据不能让报表炸）；写入严格（validatePricingInput
// 畸形 → 400，防坏数据落库后静默丢管理员意图）。两侧行为刻意不对称。
// ─────────────────────────────────────────────────────────────────────────────

// Lazily created: createLogger() requires loadConfig() to have run, and a
// module-level call would break tests that import this module cold.
let logger: pino.Logger | null = null;
function getLogger(): pino.Logger {
  if (!logger) logger = createLogger('model-pricing');
  return logger;
}

const priceField = z.number().min(0);

const basePricingSchema = z.object({
  mode: z.enum(['token', 'per_image']),
  currency: z.enum(['CNY', 'USD']),
  input: priceField.optional(),
  output: priceField.optional(),
  cache: priceField.optional(),
  perImage: priceField.optional(),
});

export type ModelPricingMode = 'token' | 'per_image';
export type PricingCurrency = 'CNY' | 'USD';

export interface ModelPricing {
  mode: ModelPricingMode;
  currency: PricingCurrency;
  /** token 模式：每 1M 输入 token 单价（缺省 0）。 */
  input: number;
  /** token 模式：每 1M 输出 token 单价（缺省 0）。 */
  output: number;
  /** token 模式：每 1M 缓存 token 单价（乘缓存读+写合计，缺省 0）。 */
  cache: number;
  /** per_image 模式：每张图片单价（缺省 0）。 */
  perImage: number;
}

/**
 * 读取侧解析（fail-open）：null/undefined → null（未配置价格）；
 * 畸形数据 → warn + null（视为未计价，报表不崩）。
 */
export function parseModelPricing(raw: unknown): ModelPricing | null {
  if (raw === undefined || raw === null) return null;
  const parsed = basePricingSchema.safeParse(raw);
  if (!parsed.success) {
    getLogger().warn(
      { issues: parsed.error.issues },
      'Invalid pricing on virtual model — treating as unpriced (fail-open)',
    );
    return null;
  }
  return normalizePricing(parsed.data);
}

export type ValidatePricingResult =
  | { ok: true; value: ModelPricing | null }
  | { ok: false; error: string };

/**
 * 写入侧校验（POST/PATCH /admin/models 用）：
 * - null → 清除价格（value: null）；
 * - 合法对象 → 归一化 value（不适用的字段剥掉、缺省字段补 0）；
 * - 畸形 → ok:false + 中文错误（路由 400）。
 */
export function validatePricingInput(raw: unknown): ValidatePricingResult {
  if (raw === null) return { ok: true, value: null };
  const parsed = basePricingSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue.path.join('.');
    return {
      ok: false,
      error: `价格配置不合法${path ? `（字段 ${path}）` : ''}：${issue.message}`,
    };
  }
  return { ok: true, value: normalizePricing(parsed.data) };
}

function normalizePricing(raw: z.infer<typeof basePricingSchema>): ModelPricing {
  if (raw.mode === 'per_image') {
    return { mode: 'per_image', currency: raw.currency, input: 0, output: 0, cache: 0, perImage: raw.perImage ?? 0 };
  }
  return {
    mode: 'token',
    currency: raw.currency,
    input: raw.input ?? 0,
    output: raw.output ?? 0,
    cache: raw.cache ?? 0,
    perImage: 0,
  };
}

export interface CostUsageInput {
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  imageCount: number;
}

/**
 * 用量 × 价格 → **原币**金额。token 模式四列按档计价（缓存读+写合计乘
 * cache 单价）；per_image 模式张数乘单价。未配置（null）返回 0。
 */
export function computeModelCost(pricing: ModelPricing | null, usage: CostUsageInput): number {
  if (!pricing) return 0;
  if (pricing.mode === 'per_image') {
    return usage.imageCount * pricing.perImage;
  }
  return (
    (usage.promptTokens / 1e6) * pricing.input +
    (usage.completionTokens / 1e6) * pricing.output +
    ((usage.cacheReadTokens + usage.cacheCreationTokens) / 1e6) * pricing.cache
  );
}

/**
 * 全量虚拟模型价目表（model_id → pricing）。virtual_models 是小表（数百行
 * 以内），一次全量查询即可；未配置/畸形的模型不进 Map（查不到 = 不计价）。
 */
export async function loadModelPricingMap(): Promise<Map<string, ModelPricing>> {
  const db = getDb();
  const rows = await db
    .select({ modelId: virtualModels.modelId, pricing: virtualModels.pricing })
    .from(virtualModels);
  const map = new Map<string, ModelPricing>();
  for (const row of rows) {
    const pricing = parseModelPricing(row.pricing);
    if (pricing) map.set(row.modelId, pricing);
  }
  return map;
}
