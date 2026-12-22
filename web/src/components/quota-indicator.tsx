'use client';

import { useState, useEffect } from 'react';
import { getQuotaStatus } from '@/lib/api';
import type { QuotaStatus } from '@/lib/types';

interface QuotaIndicatorProps {
  type: 'users' | 'apps' | 'api_keys';
  id: number;
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

export function QuotaIndicator({ type, id }: QuotaIndicatorProps) {
  const [quota, setQuota] = useState<QuotaStatus | null>(null);

  useEffect(() => {
    getQuotaStatus(type, id)
      .then(setQuota)
      .catch(() => setQuota(null));
  }, [type, id]);

  if (!quota) {
    return <span className="text-xs text-muted-foreground">-</span>;
  }

  const dailyTokens = Number(quota.usage.today.tokens);
  const dailyPct = quota.usage.today.percentage;
  const hasLimit = quota.limits.dailyTokens != null || quota.limits.monthlyTokens != null;

  if (!hasLimit) {
    return <span className="text-xs text-muted-foreground">未配置</span>;
  }

  const pct = dailyPct ?? 0;
  const color = pct >= 100 ? 'bg-red-500' : pct >= 80 ? 'bg-yellow-500' : 'bg-green-500';

  return (
    <div className="space-y-1">
      <div className="flex items-center gap-2">
        <div className="h-1.5 w-16 rounded-full bg-gray-200">
          <div
            className={`h-1.5 rounded-full ${color}`}
            style={{ width: `${Math.min(pct, 100)}%` }}
          />
        </div>
        <span className="text-xs text-muted-foreground whitespace-nowrap">
          {pct.toFixed(0)}%
        </span>
      </div>
      <p className="text-xs text-muted-foreground">
        {formatTokens(dailyTokens)}
        {quota.limits.dailyTokens != null && ` / ${formatTokens(quota.limits.dailyTokens)}`}
        <span className="text-muted-foreground/60"> tokens</span>
      </p>
    </div>
  );
}

/**
 * 侧栏用户区专用的日/月配额整宽进度条（密钥登录 user 查自己的 users 配额，
 * 点击外层区域弹出完整配额对话框由调用方处理）。与 QuotaIndicator 同数据源
 * 同配色口径（≥100 红 / ≥80 黄 / 其余绿；窗口超限亦红），轨道底色适配深色
 * 侧栏。日/月各一行：配了对应限额才渲染进度条与百分比，未配只显示用量文字。
 */
export function QuotaProgressBar({ type, id }: QuotaIndicatorProps) {
  const [quota, setQuota] = useState<QuotaStatus | null>(null);

  useEffect(() => {
    getQuotaStatus(type, id)
      .then(setQuota)
      .catch(() => setQuota(null));
  }, [type, id]);

  if (!quota) {
    // 加载中/失败静默：点击仍可打开对话框（其内部会自行重试拉取）。
    return null;
  }

  const dailyTokens = Number(quota.usage.today.tokens);
  const monthlyTokens = Number(quota.usage.month.tokens);
  const dailyOver = quota.exceededWindows?.some((w) => w.window === 'daily') ?? false;
  const monthlyOver = quota.exceededWindows?.some((w) => w.window === 'monthly') ?? false;

  return (
    <div className="space-y-1.5">
      <QuotaBarRow
        label="今日配额"
        used={dailyTokens}
        limit={quota.limits.dailyTokens}
        percentage={quota.usage.today.percentage}
        over={dailyOver}
        fallbackText={`今日 ${formatTokens(dailyTokens)} tokens`}
      />
      <QuotaBarRow
        label="本月配额"
        used={monthlyTokens}
        limit={quota.limits.monthlyTokens}
        percentage={quota.usage.month.percentage}
        over={monthlyOver}
        fallbackText={`本月 ${formatTokens(monthlyTokens)} tokens`}
      />
    </div>
  );
}

/** 一行配额：有限额时整宽轨道 + 「标签 N% · used/limit」文字；无限额时纯用量文字。 */
function QuotaBarRow({
  label,
  used,
  limit,
  percentage,
  over,
  fallbackText,
}: {
  label: string;
  used: number;
  limit: number | null;
  percentage?: number;
  /** 该窗口当前超限（exceededWindows 命中）→ 进度与文字标红。 */
  over?: boolean;
  fallbackText: string;
}) {
  if (limit == null) {
    return <p className="text-[11px] text-gray-500">{fallbackText}</p>;
  }

  const pct = percentage ?? Math.round((used / limit) * 100);
  const color = over || pct >= 100 ? 'bg-red-500' : pct >= 80 ? 'bg-yellow-500' : 'bg-green-500';
  const textClass = over || pct >= 100 ? 'text-red-400' : 'text-gray-500';

  return (
    <div className="space-y-1">
      <div className="h-1.5 w-full rounded-full bg-gray-700">
        <div
          className={`h-1.5 rounded-full ${color}`}
          style={{ width: `${Math.min(pct, 100)}%` }}
        />
      </div>
      <p className={`text-[11px] whitespace-nowrap ${textClass}`}>
        {label} {pct.toFixed(0)}% · {formatTokens(used)}/{formatTokens(limit)} tokens
        {over ? '（已超限）' : ''}
      </p>
    </div>
  );
}
