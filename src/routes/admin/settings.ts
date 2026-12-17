import { Hono } from 'hono';
import { getConfig } from '../../config/index.js';
import { getAllSettings, setSetting, SETTING_KEYS } from '../../db/repositories/settings.js';
import { listModelRecords, cleanupModelRecords } from '../../db/repositories/model-records.js';
import { ensureAdminKeyId, DEFAULT_SUMMARY_PROMPT } from '../../services/log-summary.js';
import { DEFAULT_AGENT_SYSTEM_PROMPT } from '../../agents/analysis-agent.js';
import { getLogger } from '../../utils/logger.js';

export const adminSettings = new Hono();

// Build the settings DTO from the raw key→value map, falling back to the
// config defaults when a key has not been saved yet. Shared by GET/PUT so a
// write returns the same shape the page loaded, reflecting saved values.
function settingsDto(all: Record<string, string>): {
  detailsRetentionDays: number;
  logsRetentionDays: number;
  analysisProvider: string;
  analysisModel: string;
  // Admin's custom summary template (raw saved value; '' when never saved).
  analysisPromptTemplate: string;
  // The built-in default template (always DEFAULT_SUMMARY_PROMPT) — read-only
  // reference for the UI and the "恢复默认" button.
  analysisPromptTemplateDefault: string;
  // 智能分析 Agent (separate from log-analysis — needs a tool-capable model).
  analysisAgentProvider: string;
  analysisAgentModel: string;
  analysisAgentSystemPrompt: string;
  analysisAgentSystemPromptDefault: string;
  analysisAgentReasoningEnabled: boolean;
} {
  const cfg = getConfig().log.archive;
  const d = all[SETTING_KEYS.logDetailsRetentionDays];
  const l = all[SETTING_KEYS.logLogsRetentionDays];
  return {
    detailsRetentionDays: d != null && Number.isFinite(Number(d)) ? Number(d) : cfg.maxAgeDays,
    logsRetentionDays: l != null && Number.isFinite(Number(l)) ? Number(l) : cfg.logsRetentionDays,
    analysisProvider: all[SETTING_KEYS.logAnalysisProvider] ?? '',
    analysisModel: all[SETTING_KEYS.logAnalysisModel] ?? '',
    analysisPromptTemplate: all[SETTING_KEYS.logAnalysisPromptTemplate] ?? '',
    analysisPromptTemplateDefault: DEFAULT_SUMMARY_PROMPT,
    analysisAgentProvider: all[SETTING_KEYS.analysisAgentProvider] ?? '',
    analysisAgentModel: all[SETTING_KEYS.analysisAgentModel] ?? '',
    analysisAgentSystemPrompt: all[SETTING_KEYS.analysisAgentSystemPrompt] ?? '',
    analysisAgentSystemPromptDefault: DEFAULT_AGENT_SYSTEM_PROMPT,
    // Default true: only the literal 'false' disables reasoning streaming.
    analysisAgentReasoningEnabled: all[SETTING_KEYS.analysisAgentReasoningEnabled] !== 'false',
  };
}

// GET /admin/settings - runtime-configurable system settings (log retention +
// log-analysis model). Returns a focused DTO.
adminSettings.get('/', async (c) => {
  const all = await getAllSettings();
  return c.json({ data: settingsDto(all) });
});

// PUT /admin/settings - update settings. Partial body is fine — only the
// provided fields are written; retention days must be positive integers when
// present, analysis fields are trimmed strings.
adminSettings.put('/', async (c) => {
  let body: {
    detailsRetentionDays?: number;
    logsRetentionDays?: number;
    analysisProvider?: string;
    analysisModel?: string;
    analysisPromptTemplate?: string;
    analysisAgentProvider?: string;
    analysisAgentModel?: string;
    analysisAgentSystemPrompt?: string;
    analysisAgentReasoningEnabled?: boolean;
  };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const writes: { key: string; value: string }[] = [];

  if (body.detailsRetentionDays !== undefined) {
    const n = Number(body.detailsRetentionDays);
    if (!Number.isInteger(n) || n <= 0) {
      return c.json({ error: 'detailsRetentionDays must be a positive integer' }, 400);
    }
    writes.push({ key: SETTING_KEYS.logDetailsRetentionDays, value: String(n) });
  }
  if (body.logsRetentionDays !== undefined) {
    const n = Number(body.logsRetentionDays);
    if (!Number.isInteger(n) || n <= 0) {
      return c.json({ error: 'logsRetentionDays must be a positive integer' }, 400);
    }
    writes.push({ key: SETTING_KEYS.logLogsRetentionDays, value: String(n) });
  }
  if (body.analysisProvider !== undefined) {
    writes.push({ key: SETTING_KEYS.logAnalysisProvider, value: String(body.analysisProvider).trim() });
  }
  if (body.analysisModel !== undefined) {
    writes.push({ key: SETTING_KEYS.logAnalysisModel, value: String(body.analysisModel).trim() });
  }
  if (body.analysisPromptTemplate !== undefined) {
    // No trim: a multi-line template may intentionally have leading/trailing
    // blank lines. Blank/whitespace-only values fall back to DEFAULT in
    // generateLogSummary (`tpl.trim() || DEFAULT`).
    writes.push({ key: SETTING_KEYS.logAnalysisPromptTemplate, value: String(body.analysisPromptTemplate) });
  }
  if (body.analysisAgentProvider !== undefined) {
    writes.push({
      key: SETTING_KEYS.analysisAgentProvider,
      value: String(body.analysisAgentProvider).trim(),
    });
  }
  if (body.analysisAgentModel !== undefined) {
    writes.push({
      key: SETTING_KEYS.analysisAgentModel,
      value: String(body.analysisAgentModel).trim(),
    });
  }
  if (body.analysisAgentSystemPrompt !== undefined) {
    // No trim, same rationale as analysisPromptTemplate above. buildAnalysisAgent
    // falls back to DEFAULT_AGENT_SYSTEM_PROMPT when the saved value is blank.
    writes.push({
      key: SETTING_KEYS.analysisAgentSystemPrompt,
      value: String(body.analysisAgentSystemPrompt),
    });
  }
  if (body.analysisAgentReasoningEnabled !== undefined) {
    // Stored as 'true'/'false'. Does NOT trigger ensureAdminKeyId — only the
    // provider/model fields do (reasoning is a display toggle, not a billing key).
    writes.push({
      key: SETTING_KEYS.analysisAgentReasoningEnabled,
      value: String(body.analysisAgentReasoningEnabled === true),
    });
  }

  for (const w of writes) {
    await setSetting(w.key, w.value);
  }

  // When the admin configures the log-analysis model, ensure an admin key
  // exists to bill analysis calls to — auto-create one if missing so production
  // never needs a manual `pnpm db:seed`. Idempotent; failure is non-fatal (the
  // summary endpoint re-ensures on demand). The 智能分析 Agent shares the same
  // billing anchor (ensureAdminKeyId reuses any active admin key), so configuring
  // its provider/model triggers the same ensure.
  if (
    body.analysisProvider !== undefined ||
    body.analysisModel !== undefined ||
    body.analysisAgentProvider !== undefined ||
    body.analysisAgentModel !== undefined
  ) {
    try {
      await ensureAdminKeyId();
    } catch (err) {
      getLogger().error({ err }, 'settings: failed to ensure admin billing key for analysis');
    }
  }

  // Re-read so the response reflects whatever was saved (and defaults for the
  // rest), in the same shape the page loaded.
  const all = await getAllSettings();
  return c.json({ data: settingsDto(all) });
});

// ─── 模型记录清理 ─────────────────────────────────────────────────────────────
//
// 客户端填错/未登记的模型名会原样落进 request_logs.model 并进日志/报表的模型
// 过滤器选项，永远清不掉。GET 列出出现过的模型名（含是否已登记 + 体量），
// POST 按模型名彻底删除三表记录（request_logs / request_details /
// usage_records）。两端点均不在 VIEWER_ALLOWED 白名单内 —— user/group_admin
// 被 adminAuthMiddleware 403，仅 admin/super_admin 可用（列表含全量统计）。

// GET /admin/settings/model-records — model names observed in request_logs.
adminSettings.get('/model-records', async (c) => {
  const rows = await listModelRecords();
  return c.json({ data: rows });
});

// POST /admin/settings/model-records/cleanup — destructively delete every DB
// row recorded under the given model names. Stats (reports/quota views) shrink
// accordingly; destructive + audited via pino warn.
adminSettings.post('/model-records/cleanup', async (c) => {
  let body: { models?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const raw = body.models;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 100) {
    return c.json({ error: 'models 必须为 1~100 个模型名组成的数组' }, 400);
  }
  // Trim + dedupe。空白名是合法清理目标（DB 里的空串/纯空格脏数据会进列表
  // 却显示不出名字），归一为 ''——MySQL PAD SPACE 比较语义下 IN ('') 恰好
  // 匹配 ''/' '/'  ' 等全部纯空白形态，一次删净。刻意不把空白项过滤掉：
  // 过滤会让「清理空名称行」的请求变成空数组被拒，这类行就永远删不掉了。
  const models = [...new Set(raw.map((v) => String(v).trim()))];
  if (models.some((m) => m.length > 100)) {
    return c.json({ error: '模型名长度不能超过 100' }, 400);
  }

  try {
    const result = await cleanupModelRecords(models);
    getLogger().warn({ models, ...result }, 'settings: cleaned model records');
    return c.json({ data: result });
  } catch (err) {
    getLogger().error({ err, models }, 'settings: model record cleanup failed');
    return c.json({ error: '清理失败，请稍后重试' }, 500);
  }
});
