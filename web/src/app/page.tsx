'use client';

import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { useRouter } from 'next/navigation';
import {
  getDashboardStats,
  getUsageTrend,
  listLogs,
  listUserGroups,
  getQuotaOverview,
} from '@/lib/api';
import type { DashboardStats, UsagePoint, RequestLog, QuotaOverviewItem, UserGroup } from '@/lib/types';
import { useAuth } from '@/lib/auth';
import { AppLayout } from '@/components/layout';
import { StatCard } from '@/components/stat-card';
import { DataTable } from '@/components/data-table';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { InlineCombobox } from '@/components/inline-combobox';
import { formatDateTime } from '@/lib/utils';
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
} from 'recharts';
import {
  BarChart3,
  MessageSquare,
  AlertTriangle,
  Database,
  Loader2,
  RefreshCw,
  ScrollText,
} from 'lucide-react';

// ── Quota card helper ────────────────────────────────────────────────────

interface QuotaCardItem {
  id: number;
  name: string;
  type: 'user' | 'app' | 'api_key';
  // 批量概览端点（getQuotaOverview）的扁平结构：限额 + 三窗口用量。
  // 百分比不再由后端单实体端点给出，页面端按同口径现算（见 pctOf）。
  limits: QuotaOverviewItem['limits'];
  usage: QuotaOverviewItem['usage'];
  // User-type cards only: the user's group, shown as a badge next to the name
  // and used by the group filter. undefined for api_key/app cards (no group).
  groupId?: number | null;
  groupName?: string | null;
}

// 窗口用量百分比——与后端 GET /quotas/:type/:id 的 Math.round 口径一致
//（无限额/限额为 0 时无百分比，按 0 处理）。
function pctOf(used: number, limit: number | null): number {
  return limit != null && limit > 0 ? Math.round((used / limit) * 100) : 0;
}

// 点击配额卡片跳转日志页时预设的过滤字段（跨页「日志」跳转约定：/logs?<field>=<id>，
// 与 /users→userId、/apps→appId、/api-keys→apiKeyId 行操作同一词表）
const LOG_FIELD_BY_TYPE: Record<QuotaCardItem['type'], string> = {
  user: 'userId',
  app: 'appId',
  api_key: 'apiKeyId',
};

function quotaTone(pct: number): { bar: string; text: string } {
  if (pct >= 100) return { bar: 'bg-gradient-to-r from-rose-400 to-rose-500', text: 'text-rose-600' };
  if (pct >= 80) return { bar: 'bg-gradient-to-r from-amber-400 to-amber-500', text: 'text-amber-600' };
  return { bar: 'bg-gradient-to-r from-emerald-400 to-emerald-500', text: 'text-emerald-600' };
}

function ProgressBar({ percentage, tone }: { percentage: number; tone: { bar: string; text: string } }) {
  const clamped = Math.min(percentage, 100);
  return (
    <div className="h-2 w-full rounded-full bg-slate-100 overflow-hidden">
      <div
        className={`h-2 rounded-full ${tone.bar} transition-[width] duration-300`}
        style={{ width: `${clamped}%` }}
      />
    </div>
  );
}

function formatTokens(n: number): string {
  const m = n / 1_000_000;
  if (m >= 100) return `${m.toFixed(0)}M`;
  if (m >= 10) return `${m.toFixed(1)}M`;
  if (m >= 1) return `${m.toFixed(2)}M`;
  if (m >= 0.01) return `${m.toFixed(2)}M`;
  if (n > 0) return '<0.01M';
  return '0';
}

function QuotaCard({ id, name, type, limits, usage, rank, groupName }: QuotaCardItem & { rank: number }) {
  const router = useRouter();
  const dailyPct = pctOf(usage.today, limits.dailyTokens);
  const monthlyPct = pctOf(usage.month, limits.monthlyTokens);
  const dailyTokens = usage.today;
  const monthlyTokens = usage.month;
  const lastMonthTokens = usage.lastMonth;
  const dailyTone = quotaTone(dailyPct);
  const monthlyTone = quotaTone(monthlyPct);
  // 上月按当月月限额算占比（与本月同口径 Math.round），用于环比对比；
  // 无月限额时为 0，与本月块在无限额时的表现一致。
  const lastMonthPct = pctOf(lastMonthTokens, limits.monthlyTokens);
  const lastMonthTone = quotaTone(lastMonthPct);
  // 整卡可点：跳转日志页并预设该实体的过滤字段（/logs?userId=… / appId=… / apiKeyId=…）
  const goLogs = () => router.push(`/logs?${LOG_FIELD_BY_TYPE[type]}=${id}`);

  return (
    <Card
      className="group transition-shadow hover:shadow-md cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
      onClick={goLogs}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          goLogs();
        }
      }}
      role="button"
      tabIndex={0}
      title={`查看 ${name} 的请求日志`}
      aria-label={`查看 ${name} 的请求日志`}
    >
      <CardContent className="p-5 space-y-3">
        <div className="flex items-center justify-between">
          <div className="font-medium truncate flex items-center gap-2">
            <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-slate-200 text-slate-700 text-xs font-bold align-middle">
              {rank}
            </span>
            <span className="truncate">{name}</span>
            {type === 'user' && groupName && (
              <Badge variant="outline" className="shrink-0 text-xs font-normal text-muted-foreground">
                {groupName}
              </Badge>
            )}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <ScrollText
              className="h-4 w-4 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-60"
              aria-hidden
            />
            <Badge variant="secondary" className="text-xs capitalize">
              {type}
            </Badge>
          </div>
        </div>

        <div className="space-y-1">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>今日 tokens</span>
            <span className={`font-medium ${dailyTone.text}`}>{dailyPct.toFixed(1)}%</span>
          </div>
          <ProgressBar percentage={dailyPct} tone={dailyTone} />
          <p className="text-xs text-muted-foreground">
            {formatTokens(dailyTokens)}
            {limits.dailyTokens != null && ` / ${formatTokens(limits.dailyTokens)}`}
            <span className="text-muted-foreground/60"> tokens</span>
          </p>
        </div>

        <div className="space-y-1">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>本月 tokens</span>
            <span className={`font-medium ${monthlyTone.text}`}>{monthlyPct.toFixed(1)}%</span>
          </div>
          <ProgressBar percentage={monthlyPct} tone={monthlyTone} />
          <p className="text-xs text-muted-foreground">
            {formatTokens(monthlyTokens)}
            {limits.monthlyTokens != null && ` / ${formatTokens(limits.monthlyTokens)}`}
            <span className="text-muted-foreground/60"> tokens</span>
          </p>
        </div>

        {/* 上月 tokens — 占比按当月月限额算（与本月同口径），用于环比对比 */}
        <div className="space-y-1">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>上月 tokens</span>
            <span className={`font-medium ${lastMonthTone.text}`}>{lastMonthPct.toFixed(1)}%</span>
          </div>
          <ProgressBar percentage={lastMonthPct} tone={lastMonthTone} />
          <p className="text-xs text-muted-foreground">
            {formatTokens(lastMonthTokens)}
            {limits.monthlyTokens != null && ` / ${formatTokens(limits.monthlyTokens)}`}
            <span className="text-muted-foreground/60"> tokens</span>
          </p>
        </div>

        <div className="text-xs text-muted-foreground pt-1 border-t">
          限额：{' '}
          {limits.dailyTokens
            ? `日限额：${formatTokens(limits.dailyTokens)} tokens`
            : '日限额：无限制'}
          {' / '}
          {limits.monthlyTokens
            ? `月限额：${formatTokens(limits.monthlyTokens)} tokens`
            : '月限额：无限制'}
        </div>
      </CardContent>
    </Card>
  );
}

// ── Recent logs columns ──────────────────────────────────────────────────

const logColumns = [
  {
    key: 'requestId',
    header: '请求 ID',
    render: (log: RequestLog) => (
      <span className="font-mono text-xs">{log.requestId.slice(0, 8)}...</span>
    ),
  },
  {
    key: 'model',
    header: '模型',
    render: (log: RequestLog) => log.model ?? '-',
  },
  {
    key: 'statusCode',
    header: '状态',
    render: (log: RequestLog) => {
      const code = log.statusCode;
      if (!code) return '-';
      const color =
        code >= 200 && code < 300
          ? 'text-green-600'
          : code >= 400 && code < 500
            ? 'text-yellow-600'
            : 'text-red-600';
      return <span className={`font-medium ${color}`}>{code}</span>;
    },
  },
  {
    key: 'latencyMs',
    header: '延迟',
    render: (log: RequestLog) =>
      log.latencyMs != null ? `${log.latencyMs}ms` : '-',
  },
  {
    key: 'promptTokens',
    header: 'Tokens',
    render: (log: RequestLog) => {
      const total =
        (log.promptTokens ?? 0) +
        (log.completionTokens ?? 0) +
        (log.cacheReadTokens ?? 0) +
        (log.cacheCreationTokens ?? 0);
      return total > 0 ? total.toLocaleString() : '-';
    },
  },
  {
    key: 'cacheTokens',
    header: '缓存',
    render: (log: RequestLog) => {
      const cache = (log.cacheReadTokens ?? 0) + (log.cacheCreationTokens ?? 0);
      return cache > 0 ? (
        <span className="text-amber-600 font-medium">{cache.toLocaleString()}</span>
      ) : (
        '-'
      );
    },
  },
  {
    key: 'createdAt',
    header: '时间',
    render: (log: RequestLog) => formatDateTime(log.createdAt),
  },
];

// ── Page component ───────────────────────────────────────────────────────

export default function OverviewPage() {
  // 分组管理员（group_admin）也用本页：usage/users/user-groups/logs/api-keys
  // 端点对其放行且已收口到辖组成员；apps 端点不放行（应用不属分组成员数据）
  // ——下方跳过 apps 相关请求与配额卡片。
  const { user } = useAuth();
  const isGroupAdmin = user?.role === 'group_admin';

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  // 拦截自动刷新 interval 与手动刷新按钮的并发，避免旧请求晚 resolve 覆盖新数据
  const refreshingRef = useRef(false);

  const [stats, setStats] = useState<DashboardStats | null>(null);
  const [trend, setTrend] = useState<UsagePoint[]>([]);
  const [recentLogs, setRecentLogs] = useState<RequestLog[]>([]);
  const [quotaCards, setQuotaCards] = useState<QuotaCardItem[]>([]);
  const [groups, setGroups] = useState<UserGroup[]>([]);
  // 统一配额筛选（单下拉，各选项互斥）：
  //   'all' = 全部; 'users' = 只看用户; 'apps' = 只看应用; 'api_keys' = 只看密钥;
  //   'none' = 未归组用户; `group:${id}` = 指定分组的用户
  const [filter, setFilter] = useState<string>('all');

  // 加载数据。initial=true（首次/重试）走全屏 loading；initial=false（自动/手动刷新）
  // 只转刷新按钮图标、不卸载页面内容，从而保留 filter 与滚动位置。
  // 刷新失败静默（保留已显示的旧数据）；仅首次加载失败才设 fatal error。
  // refreshingRef 拦截 interval 与手动刷新的并发，避免旧请求晚 resolve 覆盖新数据。
  const load = useCallback(async (initial: boolean) => {
    if (initial) {
      setLoading(true);
      setError(null);
    } else {
      if (refreshingRef.current) return;
      refreshingRef.current = true;
      setRefreshing(true);
    }
    try {
      // 配额卡片走批量端点 getQuotaOverview（1 个请求返回全部配了限额的
      // 实体 + 三窗口用量，服务端已按 group_admin 收口 apps/users/api_keys
      // 范围），取代旧的 listUsers/listApiKeys/listApps + 逐实体
      // getQuotaStatus N+1（150 个请求 × 各 3 个 SUM 查询，且列表分页
      // pageSize=50 会把早期实体静默挤出卡片候选）。
      const results = await Promise.allSettled([
        getDashboardStats(),
        getUsageTrend({ period: '7d' }),
        listLogs({ page: 1, pageSize: 10 }),
        listUserGroups(),
        getQuotaOverview(),
      ]);

      // Stats
      if (results[0].status === 'fulfilled') {
        setStats(results[0].value);
      }

      // Trend
      if (results[1].status === 'fulfilled') {
        setTrend(results[1].value);
      }

      // Recent logs
      if (results[2].status === 'fulfilled') {
        setRecentLogs(results[2].value.data);
      }

      const groupList =
        results[3].status === 'fulfilled' ? results[3].value : [];
      setGroups(groupList);

      // Quota cards: 批量端点只返回配了日/月限额的实体（filter 仅作防御），
      // 排序不变：月用量降序 → 日用量降序 → 名称。
      if (results[4].status === 'fulfilled') {
        const overview = results[4].value;
        const quotaItems: QuotaCardItem[] = [
          ...overview.users.map((u): QuotaCardItem => ({
            id: u.id,
            name: u.name,
            type: 'user',
            limits: u.limits,
            usage: u.usage,
            groupId: u.groupId ?? null,
            groupName:
              u.groupId != null
                ? groupList.find((g) => g.id === u.groupId)?.name ?? null
                : null,
          })),
          ...overview.apiKeys.map((k): QuotaCardItem => ({
            id: k.id,
            name: k.name,
            type: 'api_key',
            limits: k.limits,
            usage: k.usage,
          })),
          ...overview.apps.map((a): QuotaCardItem => ({
            id: a.id,
            name: a.name,
            type: 'app',
            limits: a.limits,
            usage: a.usage,
          })),
        ];
        setQuotaCards(
          quotaItems
            .filter(
              (item) =>
                item.limits.dailyTokens != null ||
                item.limits.monthlyTokens != null,
            )
            .sort((a, b) => {
              const aMonth = a.usage.month || 0;
              const bMonth = b.usage.month || 0;
              if (aMonth !== bMonth) return bMonth - aMonth;
              const aToday = a.usage.today || 0;
              const bToday = b.usage.today || 0;
              if (aToday !== bToday) return bToday - aToday;
              return a.name.localeCompare(b.name, 'zh');
            }),
        );
      }

      // Set error only if critical data failed —— 仅首次加载；刷新失败保留旧数据
      if (initial && results[0].status === 'rejected') {
        setError('加载面板数据失败');
      }
    } catch {
      if (initial) setError('请确认管理 API 已启动且可访问。');
    } finally {
      if (initial) setLoading(false);
      else {
        refreshingRef.current = false;
        setRefreshing(false);
      }
    }
    // isGroupAdmin 不再参与数据加载（group_admin 的范围收口在批量端点内
    // 完成，apps 也不再需要前端按角色跳过请求），仅用于渲染期下拉选项。
  }, []);

  useEffect(() => {
    load(true);
    // 每 10 分钟自动刷新一次（与手动刷新按钮共用 load(false)，并发由 refreshingRef 拦截）
    const id = setInterval(() => load(false), 10 * 60 * 1000);
    return () => clearInterval(id);
  }, [load]);

  // 单一筛选器作用于配额卡片，各选项互斥（下拉同时只能选中一个）：
  //   类型维度('apps'/'api_keys')只保留对应类型；
  //   分组维度('none'/`group:${id}`)只对 user 生效（app/api_key 无分组）。
  // NOTE: this useMemo must stay ABOVE the `loading`/`error` early returns —
  // a hook called after a conditional return violates the Rules of Hooks
  // (previous render had loading=true → return, so useMemo never ran; next
  // render runs it → React sees a changed hook order and throws).
  const visibleCards = useMemo(() => {
    if (filter === 'all') return quotaCards;
    if (filter === 'users') return quotaCards.filter((item) => item.type === 'user');
    if (filter === 'apps') return quotaCards.filter((item) => item.type === 'app');
    if (filter === 'api_keys') return quotaCards.filter((item) => item.type === 'api_key');
    const gid = filter === 'none' ? null : Number(filter.slice('group:'.length));
    return quotaCards.filter((item) => {
      if (item.type !== 'user') return false;
      return (item.groupId ?? null) === gid;
    });
  }, [quotaCards, filter]);

  // 类型过滤选项仅在有对应类型配额卡片时出现，避免选出空列表
  const hasUsers = quotaCards.some((item) => item.type === 'user');
  const hasApps = quotaCards.some((item) => item.type === 'app');
  const hasKeys = quotaCards.some((item) => item.type === 'api_key');

  // ── Loading state ────────────────────────────────────────────────────────

  if (loading) {
    return (
      <AppLayout>
        <div className="flex items-center justify-center h-64">
          <Loader2 className="h-8 w-8 animate-spin text-primary" />
        </div>
      </AppLayout>
    );
  }

  // ── Error state ──────────────────────────────────────────────────────────

  if (error && !stats) {
    return (
      <AppLayout>
        <Card className="border-red-200">
          <CardContent className="flex items-center gap-3 p-6">
            <AlertTriangle className="h-5 w-5 text-red-500 shrink-0" />
            <p className="text-sm text-red-600">{error}</p>
            <Button
              variant="outline"
              size="sm"
              className="ml-auto shrink-0"
              onClick={() => load(true)}
              disabled={loading}
            >
              {loading && <Loader2 className="animate-spin" />}
              重试
            </Button>
          </CardContent>
        </Card>
      </AppLayout>
    );
  }

  // ── Render ───────────────────────────────────────────────────────────────

  const formatNumber = (n: number) => n.toLocaleString();
  const formatPercent = (rate: number) => `${(rate * 100).toFixed(1)}%`;

  return (
    <AppLayout>
      <div className="space-y-6">
        {/* Stat cards */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <StatCard
            title="总请求数"
            value={stats ? formatNumber(stats.totalRequests) : '0'}
            subtitle={stats ? `近 30 天 · 今日：${formatNumber(stats.requestsToday)}` : undefined}
            icon={<MessageSquare className="h-6 w-6" />}
          />
          <StatCard
            title="总 Token 数"
            value={stats ? formatTokens(stats.totalTokens) : '0'}
            subtitle={stats ? `近 30 天 · 今日：${formatTokens(stats.tokensToday)}` : undefined}
            icon={<BarChart3 className="h-6 w-6" />}
          />
          <StatCard
            title="缓存命中 Token"
            value={stats ? formatTokens(stats.cacheTokens30d ?? 0) : '0'}
            subtitle={
              stats
                ? `近 30 天 · 今日：${formatTokens(stats.cacheTokensToday ?? 0)}` +
                  (stats.totalTokens > 0
                    ? ` · 占比 ${(((stats.cacheTokens30d ?? 0) / stats.totalTokens) * 100).toFixed(1)}%`
                    : '')
                : undefined
            }
            icon={<Database className="h-6 w-6" />}
          />
          <StatCard
            title="错误率"
            value={stats ? formatPercent(stats.errorRate) : '0%'}
            subtitle={
              stats ? `近 30 天 · 今日：${formatPercent(stats.errorRateToday ?? 0)}` : undefined
            }
            icon={<AlertTriangle className="h-6 w-6" />}
          />
        </div>

        {/* Usage trend chart */}
        <Card>
          <CardHeader>
            <CardTitle>用量趋势（7 天）</CardTitle>
          </CardHeader>
          <CardContent>
            {trend.length === 0 ? (
              <div className="flex items-center justify-center py-12">
                <p className="text-sm text-muted-foreground">
                  暂无用量数据
                </p>
              </div>
            ) : (
              <ResponsiveContainer width="100%" height={300}>
                <LineChart data={trend}>
                  <CartesianGrid strokeDasharray="3 3" />
                  <XAxis
                    dataKey="time"
                    tickFormatter={(val: string) =>
                      new Date(val.replace(/Z$/, '')).toLocaleDateString('zh-CN', {
                        month: 'short',
                        day: 'numeric',
                      })
                    }
                  />
                  <YAxis yAxisId="left" />
                  <YAxis
                    yAxisId="right"
                    orientation="right"
                    tickFormatter={(v: number) => formatTokens(v)}
                  />
                  <Tooltip
                    labelFormatter={(val: string) =>
                      new Date(val.replace(/Z$/, '')).toLocaleDateString('zh-CN')
                    }
                    formatter={(value, name) =>
                      name === '请求数'
                        ? [Number(value).toLocaleString(), name]
                        : [formatTokens(Number(value)), name]
                    }
                  />
                  <Line
                    yAxisId="left"
                    type="monotone"
                    dataKey="requests"
                    stroke="#6366f1"
                    strokeWidth={2}
                    dot={false}
                    name="请求数"
                  />
                  <Line
                    yAxisId="right"
                    type="monotone"
                    dataKey="tokens"
                    stroke="#22c55e"
                    strokeWidth={2}
                    dot={false}
                    name="Tokens"
                  />
                  <Line
                    yAxisId="right"
                    type="monotone"
                    dataKey="cacheTokens"
                    stroke="#f59e0b"
                    strokeWidth={2}
                    dot={false}
                    name="缓存 Tokens"
                  />
                </LineChart>
              </ResponsiveContainer>
            )}
          </CardContent>
        </Card>

        {/* Quota status cards */}
        {quotaCards.length > 0 && (
          <div>
            <div className="mb-3 flex items-center justify-between gap-2">
              <h2 className="text-lg font-semibold">配额状态</h2>
              <div className="flex items-center gap-2">
                {(groups.length > 0 || hasUsers || hasApps || hasKeys) && (
                  <div className="w-[180px]">
                    <InlineCombobox
                      options={[
                        ...(hasUsers ? [{ value: 'users', label: '全部用户' }] : []),
                        ...(hasApps ? [{ value: 'apps', label: '全部应用' }] : []),
                        ...(hasKeys ? [{ value: 'api_keys', label: '全部密钥' }] : []),
                        // 「未归组」只对管理员有意义：分组管理员的用户列表已被
                        // 服务端限定在辖管分组内，未归组用户（无 groupId）不可
                        // 能出现在其配额卡片里，选项选了恒为空，故不显示。
                        ...(groups.length > 0 && !isGroupAdmin
                          ? [{ value: 'none', label: '未归组' }]
                          : []),
                        ...groups.map((g) => ({ value: `group:${g.id}`, label: g.name })),
                      ]}
                      value={filter === 'all' ? '' : filter}
                      onChange={(v) => setFilter(v || 'all')}
                      placeholder="全部"
                      searchPlaceholder="搜索分组名..."
                      emptyText="未找到"
                      allowClear
                      clearLabel="全部"
                    />
                  </div>
                )}
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => load(false)}
                  disabled={refreshing}
                >
                  <RefreshCw className={refreshing ? 'animate-spin' : ''} />
                  刷新
                </Button>
              </div>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              {visibleCards.map((item, idx) => (
                <QuotaCard key={`${item.type}-${item.id}`} {...item} rank={idx + 1} />
              ))}
            </div>
            {visibleCards.length === 0 && (
              <p className="py-8 text-center text-sm text-muted-foreground">
                该筛选下暂无配额项。
              </p>
            )}
          </div>
        )}

        {/* Recent requests table */}
        <div>
          <h2 className="text-lg font-semibold mb-3">最近请求</h2>
          <DataTable
            columns={logColumns}
            data={recentLogs}
            keyExtractor={(log) => log.id}
            emptyMessage="暂无请求记录"
          />
        </div>
      </div>
    </AppLayout>
  );
}
