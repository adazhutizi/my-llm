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

/**
 * POST /openai/v1/images/edits — 图像编辑透传(gpt-image 系列)。
 *
 * 与 generations 同范式(网关认证/限流/配额/日志 + 换虚拟模型名 + 响应原样返回),
 * 唯一差异是请求体为 **multipart/form-data**(生成走 JSON、编辑走 multipart):
 * - 官方 SDK 多图用 repeated `image[]` 字段、单图/掩码用 `image`/`mask`;
 *   `parseBody({ all: true })` 把重复字段聚合为数组,单字段保持标量。
 * - 换 model 必须解析后重建 FormData(字段名/文件原样保留),不能 JSON 透传。
 * - BaseProvider.send() 对 FormData body 原样交给 fetch 自动生成 boundary
 *   头(手动 stringify 会把 File 变成 `{}`),路由侧不设 Content-Type。
 *
 * 日志侧:requestLogMiddleware 对 multipart 记元信息(model/prompt/n 与文件
 * 名/大小),文件内容不落库。记账与 generations 完全同口径:gpt-image 按真实
 * usage 记 token(含 cache 拆解)、`n` 记张数(默认 1)、无 usage 的旧系列记 0。
 */
export const imageEdits = new Hono();

imageEdits.post('/', async (c) => {
  let form: Record<string, string | File | (string | File)[]>;
  try {
    form = await c.req.parseBody({ all: true });
  } catch {
    return c.json(
      formatOpenAIError(Errors.invalidRequest('Invalid multipart/form-data body')),
      400,
    );
  }

  const modelRaw = Array.isArray(form.model) ? form.model[0] : form.model;
  if (typeof modelRaw !== 'string' || !modelRaw) {
    return c.json(
      formatOpenAIError(Errors.invalidRequest('model is required')),
      400,
    );
  }
  const modelId = modelRaw;

  try {
    // 借调限定 + 凭证覆盖:同 generations(dedicated key 手动借调生效时仅允许
    // 借调服务商的模型,上游凭证用借来的 key)。
    const { resolved, providerCfg } = await resolveModelWithBorrow(
      modelId,
      borrowOverrideFromAuth(c.get('auth')),
    );

    // Anthropic does not support image editing
    if (providerCfg.apiType === 'anthropic') {
      return c.json(
        formatOpenAIError(
          Errors.invalidRequest(
            `Provider '${resolved.provider}' does not support image editing. Use an OpenAI-compatible provider.`,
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

    // Rebuild the form: keep every field name / file / order as the client sent
    // it (image[], image, mask, prompt, n, size, quality, input_fidelity …),
    // swapping ONLY the model value (virtual → real). Unknown fields pass
    // through untouched — upstream is the authority on what it accepts.
    const passthroughForm = new FormData();
    for (const [key, value] of Object.entries(form)) {
      const values = Array.isArray(value) ? value : [value];
      for (const v of values) {
        if (key === 'model') continue; // appended once below
        if (v instanceof File) passthroughForm.append(key, v, v.name);
        else passthroughForm.append(key, v);
      }
    }
    passthroughForm.append('model', resolved.realModel);

    // Content-Type 刻意不设:fetch 发 FormData 时自动生成带 boundary 的
    // multipart 头,手动设置(哪怕复用客户端原值)会因 boundary 对不上被
    // 上游解析失败。send() 也会防御性剥掉 Content-Type(见 base.ts)。
    const upstreamReq: UpstreamRequest = {
      url: `${providerCfg.baseUrl}/images/edits`,
      method: 'POST',
      headers: {
        Authorization: `Bearer ${providerCfg.apiKey}`,
      },
      body: passthroughForm,
    };

    const upstreamRes = await provider.send(upstreamReq);

    if (upstreamRes.status >= 400) {
      // 上游 4xx/5xx 也要落请求日志(与 generations 同口径):不设 usage 则
      // requestLogMiddleware 按 usage===undefined 判为「未到达 handler」跳过
      // 落库,/logs 看不到这条上游 429/401。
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

    // Token usage / image count:与 generations 完全同口径(gpt-image 系列
    // 按真实 usage 记 token 并拆 cache;`n` 是 form 字符串字段,同款回退 1)。
    const usageBody = (upstreamRes.body as Record<string, unknown> | null)?.usage;
    const { promptTokens, completionTokens, cacheRead } = usageBody
      ? splitOpenAIUsage(usageBody)
      : { promptTokens: 0, completionTokens: 0, cacheRead: 0 };
    const nRaw = Array.isArray(form.n) ? form.n[0] : form.n;
    c.set('usage', {
      model: modelId,
      provider: resolved.provider,
      promptTokens,
      completionTokens,
      cacheReadTokens: cacheRead,
      imageCount: Math.max(1, Math.floor(Number(nRaw) || 1)),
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
