import { Hono } from 'hono';
import {
  resolveModelWithBorrow,
  borrowOverrideFromAuth,
  createProvider,
} from '../../services/model-router.js';
import {
  GatewayError,
  Errors,
  formatOpenAIError,
  type GatewayStatusCode,
} from '../../utils/errors.js';
import type { UsageData } from '../../middleware/usage-track.js';
import type { UpstreamRequest } from '../../providers/base.js';
import { splitOpenAIUsage } from '../../providers/openai.js';
import { logUpstreamError } from '../../utils/upstream-error.js';

export const imageGenerations = new Hono();

imageGenerations.post('/', async (c) => {
  let requestBody: Record<string, unknown>;
  try {
    requestBody = await c.req.json();
  } catch {
    return c.json(
      formatOpenAIError(Errors.invalidRequest('Invalid JSON body')),
      400,
    );
  }

  const modelId = requestBody.model as string;
  if (!modelId) {
    return c.json(
      formatOpenAIError(Errors.invalidRequest('model is required')),
      400,
    );
  }

  try {
    // 借调限定 + 凭证覆盖：dedicated key 手动借调生效时仅允许借调服务商的模型，
    // 上游凭证用借来的 key（见 resolveModelWithBorrow）。
    const { resolved, providerCfg } = await resolveModelWithBorrow(
      modelId,
      borrowOverrideFromAuth(c.get('auth')),
    );

    // Anthropic does not support image generation
    if (providerCfg.apiType === 'anthropic') {
      return c.json(
        formatOpenAIError(
          Errors.invalidRequest(
            `Provider '${resolved.provider}' does not support image generation. Use an OpenAI-compatible provider.`,
          ),
        ),
        400,
      );
    }

    const provider = createProvider(
      resolved.provider,
      providerCfg,
      providerCfg.apiType,
    );

    // Passthrough: forward body as-is, only swap virtual model for real model
    const passthroughBody = { ...requestBody, model: resolved.realModel };

    const upstreamReq: UpstreamRequest = {
      url: `${providerCfg.baseUrl}/images/generations`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${providerCfg.apiKey}`,
      },
      body: passthroughBody,
    };

    const upstreamRes = await provider.send(upstreamReq);

    if (upstreamRes.status >= 400) {
      // 上游 4xx/5xx 也要落请求日志(对齐三路由 2026-08 修复口径):不设 usage 则
      // requestLogMiddleware 按 usage===undefined 判为「未到达 handler」跳过落库,
      // /logs 看不到这条上游 429/401。catch 分支刻意不设(未到上游,同 embeddings)。
      c.set('usage', {
        model: modelId,
        provider: resolved.provider,
        promptTokens: 0,
        completionTokens: 0,
        isError: true,
      } satisfies UsageData);
      logUpstreamError('Images', upstreamRes.status, {
        requestId: c.get('requestId'),
        provider: resolved.provider,
        model: modelId,
        body: JSON.stringify(upstreamRes.body) ?? '',
      });
      const err = Errors.providerError(
        `Upstream error (${upstreamRes.status}): ${JSON.stringify(upstreamRes.body)}`,
      );
      return c.json(
        formatOpenAIError(err),
        (upstreamRes.status >= 500 ? 502 : upstreamRes.status) as GatewayStatusCode,
      );
    }

    // Token usage: gpt-image 系列按 token 计费（text/image input + image
    // output tokens），响应带 OpenAI 形态 usage（input_tokens 已含 cached
    // 子集，经 splitOpenAIUsage 拆解，与 chat 链路同口径）；旧 DALL·E 系列
    // 响应无 usage → 记 0，按张计费（per_image 价格模式）不受影响。
    // Image count: the request's `n` (what per-image billing multiplies; API
    // default is 1). Malformed / out-of-range values fall back to 1 rather than
    // rejecting: upstream is the authority on bad input, we only need a sane
    // billing proxy.
    const usageBody = (upstreamRes.body as Record<string, unknown> | null)?.usage;
    const { promptTokens, completionTokens, cacheRead } = usageBody
      ? splitOpenAIUsage(usageBody)
      : { promptTokens: 0, completionTokens: 0, cacheRead: 0 };
    c.set('usage', {
      model: modelId,
      provider: resolved.provider,
      promptTokens,
      completionTokens,
      cacheReadTokens: cacheRead,
      imageCount: Math.max(1, Math.floor(Number(requestBody.n) || 1)),
      isError: false,
    } satisfies UsageData);

    // Passthrough: return upstream response unchanged
    return c.json(upstreamRes.body);
  } catch (err) {
    if (err instanceof GatewayError) {
      return c.json(formatOpenAIError(err), err.statusCode);
    }
    const unexpected = Errors.internal(
      err instanceof Error ? err.message : 'Unexpected error',
    );
    return c.json(formatOpenAIError(unexpected), 500);
  }
});
