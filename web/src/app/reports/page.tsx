'use client';

import { Suspense, useCallback, useEffect, useState } from 'react';
import { useSearchParams, useRouter } from 'next/navigation';
import { AppLayout } from '@/components/layout';
import { StatCard } from '@/components/stat-card';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@/components/ui/select';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs';
import { InlineCombobox } from '@/components/inline-combobox';
import { TrendChart, DistributionCharts, CostTrendChart, formatCost, type DistDatum } from '@/components/report-charts';
import {
  getReportOverview,
  getReportTrends,
  getReportByModel,
  getReportByProvider,
  getReportByStatus,
  getReportCost,
  getLogFilterOptions,
  listUsers,
  listApiKeys,
  listApps,
  listUserGroups,
} from '@/lib/api';
import type {
  ReportOverview,
  ReportTrendPoint,
  ReportDimensionItem,
  ReportStatusItem,
  ReportCostData,
  ReportGranularity,
  ReportFilterParams,
  User,
  ApiKey,
  App,
  UserGroup,
} from '@/lib/types';
import { beijingTodayStart, toBeijingDateTimeLocal } from '@/lib/utils';
import { useAuth, isScopedViewer } from '@/lib/auth';
import {
  Loader2,
  Search,
  RotateCcw,
  FileText,
  MessageSquare,
  BarChart3,
  Database,
  AlertTriangle,
  Coins,
} from 'lucide-react';

// Stock window per trend granularity (Beijing-day boundaries — the backend
// parses the naive datetime-local string as CST, same basis as /logs; end is
// always [today 23:59]). 7 days is right for daily buckets but degenerate for
// week/month (1-2 points) and over-dense for hour (~170 points), so each
// granularity gets a window that yields a readable number of buckets:
// hour→48h, day→7d, week→12w (~a quarter), month→12m (~a year).
function defaultDates(granularity: ReportGranularity) {
  const today = beijingTodayStart();
  const start = new Date(today);
  switch (granularity) {
    case 'hour':
      start.setUTCDate(start.getUTCDate() - 1);
      break;
    case 'week':
      start.setUTCDate(start.getUTCDate() - 84);
      break;
    case 'month':
      start.setUTCMonth(start.getUTCMonth() - 12);
      break;
    default:
      start.setUTCDate(start.getUTCDate() - 7);
      break;
  }
  const end = new Date(today.getTime() + 24 * 60 * 60 * 1000 - 1000);
  return { dateFrom: toBeijingDateTimeLocal(start), dateTo: toBeijingDateTimeLocal(end) };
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

const formatNumber = (n: number) => n.toLocaleString();
const formatPercent = (rate: number) => `${(rate * 100).toFixed(1)}%`;

function ReportsPageContent() {
  // Read preset filters from the URL (?userId / ?apiKeyId / …) so deep links
  // from other pages land on a pre-filtered view — same field names as /logs,
  // so the 7 jump buttons share one query shape. useSearchParams forces this
  // route client-side under static export, hence the <Suspense> boundary below.
  const searchParams = useSearchParams();
  const router = useRouter();
  // 密钥登录（role='user'）：查询范围被后端强制钉在自己身上，实体过滤器与
  // 实体选项加载全部关闭（选项接口对其 403）。
  const { user } = useAuth();
  const isUserViewer = isScopedViewer(user?.role); // 受限查看者（密钥登录 user / 分组管理员 group_admin），只读口径相同

  const [filters, setFilters] = useState({
    model: searchParams.get('model') ?? '',
    provider: searchParams.get('provider') ?? '',
    statusCode: '',
    requestPath: '',
    userAgent: '',
    featureId: searchParams.get('featureId') ?? '',
    appUserId: searchParams.get('appUserId') ?? '',
    userId: searchParams.get('userId') ?? '',
    apiKeyId: searchParams.get('apiKeyId') ?? '',
    appId: searchParams.get('appId') ?? '',
    groupId: '',
    hideArchived: false,
  });
  const [dateFrom, setDateFrom] = useState(searchParams.get('from') ?? defaultDates('day').dateFrom);
  const [dateTo, setDateTo] = useState(searchParams.get('to') ?? defaultDates('day').dateTo);
  // Which granularity the current window is the stock default of — null once
  // the user edits the inputs (or a deep link pins ?from). Switching granularity
  // re-derives the window only while it is still default-state, so user-picked
  // ranges are never silently overwritten.
  const [datePreset, setDatePreset] = useState<ReportGranularity | null>(searchParams.get('from') ? null : 'day');
  const [granularity, setGranularity] = useState<ReportGranularity>('day');

  const [filterOptions, setFilterOptions] = useState<{ models: string[]; providers: string[] }>({ models: [], providers: [] });
  const [users, setUsers] = useState<User[]>([]);
  const [apiKeys, setApiKeys] = useState<ApiKey[]>([]);
  const [apps, setApps] = useState<App[]>([]);
  const [groups, setGroups] = useState<UserGroup[]>([]);

  const [overview, setOverview] = useState<ReportOverview | null>(null);
  const [trends, setTrends] = useState<ReportTrendPoint[]>([]);
  const [byModel, setByModel] = useState<ReportDimensionItem[]>([]);
  const [byProvider, setByProvider] = useState<ReportDimensionItem[]>([]);
  const [byStatus, setByStatus] = useState<ReportStatusItem[]>([]);
  const [cost, setCost] = useState<ReportCostData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // ── Filter option loading (mirrors /logs) ─────────────────────────────────
  useEffect(() => {
    getLogFilterOptions().then(setFilterOptions).catch(() => {});
    // 密钥登录只保留模型/服务商名单；实体选项接口对其 403，直接不发。
    if (isUserViewer) return;
    listApps({ pageSize: 200 }).then((res) => setApps(res.data)).catch(() => {});
    listUserGroups().then(setGroups).catch(() => {});
  }, [isUserViewer]);

  // Users scoped by group (group pick clears the user pick — see Select onChange).
  useEffect(() => {
    if (isUserViewer) return;
    const groupId = filters.groupId ? Number(filters.groupId) : undefined;
    listUsers({ pageSize: 200, groupId })
      .then((res) => setUsers(res.data))
      .catch(() => setUsers([]));
  }, [filters.groupId, isUserViewer]);

  // API keys scoped by group/user (user takes precedence as the more specific filter).
  useEffect(() => {
    if (isUserViewer) return;
    const params: { pageSize: number; userId?: number; groupId?: number } = { pageSize: 200 };
    if (filters.userId) {
      params.userId = Number(filters.userId);
    } else if (filters.groupId) {
      params.groupId = Number(filters.groupId);
    }
    listApiKeys(params).then((res) => setApiKeys(res.data)).catch(() => setApiKeys([]));
  }, [filters.groupId, filters.userId, isUserViewer]);

  // Keep filters in sync when the URL query changes (e.g. jumping here from
  // /logs with a different ?userId or ?from/?to window).
  useEffect(() => {
    const userId = searchParams.get('userId') ?? '';
    const apiKeyId = searchParams.get('apiKeyId') ?? '';
    const appUserId = searchParams.get('appUserId') ?? '';
    const featureId = searchParams.get('featureId') ?? '';
    const model = searchParams.get('model') ?? '';
    const appId = searchParams.get('appId') ?? '';
    const provider = searchParams.get('provider') ?? '';
    setFilters((prev) =>
      prev.userId === userId && prev.apiKeyId === apiKeyId && prev.appUserId === appUserId && prev.featureId === featureId && prev.model === model && prev.appId === appId && prev.provider === provider
        ? prev
        : { ...prev, userId, apiKeyId, appUserId, featureId, model, appId, provider },
    );
    const from = searchParams.get('from');
    const to = searchParams.get('to');
    if (from) setDateFrom((prev) => (prev === from ? prev : from));
    if (to) setDateTo((prev) => (prev === to ? prev : to));
    // A deep-linked ?from pins a custom window — granularity switches stop re-deriving it.
    if (from) setDatePreset(null);
  }, [searchParams]);

  // Build the backend filter params from the current draft. Mirrors how /logs
  // composes its params (numbers via parseInt, hideArchived as boolean→'true',
  // naive datetime-local strings carried straight through).
  const buildParams = useCallback((): ReportFilterParams => {
    const p: ReportFilterParams = {};
    if (filters.model) p.model = filters.model;
    if (filters.provider) p.provider = filters.provider;
    if (filters.statusCode) p.statusCode = parseInt(filters.statusCode);
    if (filters.featureId) p.featureId = filters.featureId;
    if (filters.appUserId) p.appUserId = filters.appUserId;
    // 密钥登录：实体维度不外发——后端强制覆盖 userId，不发可免掉无效参数。
    if (!isUserViewer) {
      if (filters.userId) p.userId = parseInt(filters.userId);
      if (filters.apiKeyId) p.apiKeyId = parseInt(filters.apiKeyId);
      if (filters.appId) p.appId = parseInt(filters.appId);
      if (filters.groupId) p.groupId = parseInt(filters.groupId);
    }
    if (filters.requestPath) p.requestPath = filters.requestPath;
    if (filters.userAgent) p.userAgent = filters.userAgent;
    if (filters.hideArchived) p.hideArchived = true;
    if (dateFrom) p.startDate = dateFrom;
    if (dateTo) p.endDate = dateTo;
    return p;
  }, [filters, dateFrom, dateTo, isUserViewer]);

  const load = useCallback(async () => {
    const params = buildParams();
    setLoading(true);
    setError(null);
    try {
      const results = await Promise.allSettled([
        getReportOverview(params),
        getReportTrends({ ...params, granularity }),
        getReportByModel(params),
        getReportByProvider(params),
        getReportByStatus(params),
        getReportCost({ ...params, granularity }),
      ]);
      if (results[0].status === 'fulfilled') setOverview(results[0].value);
      if (results[1].status === 'fulfilled') setTrends(results[1].value);
      if (results[2].status === 'fulfilled') setByModel(results[2].value);
      if (results[3].status === 'fulfilled') setByProvider(results[3].value);
      if (results[4].status === 'fulfilled') setByStatus(results[4].value);
      if (results[5].status === 'fulfilled') setCost(results[5].value);
      // Only fatal if every endpoint rejected (partial failures keep the charts
      // that did load, mirroring the overview page's tolerant policy).
      if (results.every((r) => r.status === 'rejected')) {
        setError('加载报表数据失败，请确认管理 API 已启动');
      }
    } catch {
      setError('加载报表数据失败，请确认管理 API 已启动');
    } finally {
      setLoading(false);
    }
  }, [buildParams, granularity]);

  useEffect(() => {
    load();
  }, [load]);

  const handleReset = () => {
    const d = defaultDates(granularity);
    setFilters({
      model: '', provider: '', statusCode: '', requestPath: '', userAgent: '',
      featureId: '', appUserId: '', userId: '', apiKeyId: '', appId: '', groupId: '',
      hideArchived: false,
    });
    setDateFrom(d.dateFrom);
    setDateTo(d.dateTo);
    setDatePreset(granularity);
  };

  // Switching trend granularity re-derives the date window while it is still in
  // default state (see datePreset) so bucket counts stay readable — hour gets
  // ~48 points instead of ~170, week/month get ~13 instead of 1-2. A custom
  // window (user-edited or deep-linked) is left untouched.
  const handleGranularityChange = (g: ReportGranularity) => {
    setGranularity(g);
    if (datePreset !== null && datePreset !== g) {
      const d = defaultDates(g);
      setDateFrom(d.dateFrom);
      setDateTo(d.dateTo);
      setDatePreset(g);
    }
  };

  // Deep-link to /logs carrying the fields /logs reads from the URL (entity
  // filters + the date window as ?from/?to — the mirror of /logs's
  // handleGoReport. status/groupId/path/UA are NOT read by /logs's URL preset,
  // so omitting them matches what /logs would actually apply).
  const buildLogQuery = () => {
    const p: Record<string, string> = {};
    if (filters.model) p.model = filters.model;
    if (filters.provider) p.provider = filters.provider;
    // 密钥登录不带实体字段（后端强制钉 userId，带了也会被覆盖）。
    if (!isUserViewer) {
      if (filters.userId) p.userId = filters.userId;
      if (filters.apiKeyId) p.apiKeyId = filters.apiKeyId;
      if (filters.appId) p.appId = filters.appId;
    }
    if (filters.appUserId) p.appUserId = filters.appUserId;
    if (filters.featureId) p.featureId = filters.featureId;
    if (dateFrom) p.from = dateFrom;
    if (dateTo) p.to = dateTo;
    return new URLSearchParams(p).toString();
  };

  // Map dimension payloads into the label/value shape DistributionCharts wants.
  const modelData: DistDatum[] = byModel.map((i) => ({ label: i.key ?? '未知', value: i.totalTokens }));
  const providerData: DistDatum[] = byProvider.map((i) => ({ label: i.key ?? '未知', value: i.totalTokens }));
  const statusData: DistDatum[] = byStatus.map((i) => ({
    label: i.statusClass == null ? '未知' : `${i.statusClass}`,
    value: i.totalRequests,
  }));

  const cacheTokens = overview
    ? overview.totalCacheReadTokens + overview.totalCacheCreationTokens
    : 0;

  return (
    <div className="space-y-6">
      {/* ── Filter bar (mirrors /logs, minus the archive button) ─────────────── */}
      <div className="flex flex-wrap gap-4 items-end">
        <div>
          <Label>开始时间</Label>
          <Input
            type="datetime-local"
            value={dateFrom}
            onChange={(e) => {
              setDateFrom(e.target.value);
              setDatePreset(null);
            }}
          />
        </div>
        <div>
          <Label>结束时间</Label>
          <Input
            type="datetime-local"
            value={dateTo}
            onChange={(e) => {
              setDateTo(e.target.value);
              setDatePreset(null);
            }}
          />
        </div>
        <div className="w-[200px]">
          <Label>服务商</Label>
          <InlineCombobox
            options={Array.from(new Set([filters.provider, ...filterOptions.providers])).filter(Boolean).map((p) => ({ value: p, label: p }))}
            value={filters.provider}
            onChange={(v) => setFilters({ ...filters, provider: v })}
            placeholder="全部服务商"
            searchPlaceholder="搜索服务商..."
            emptyText="未找到服务商"
            allowClear
            clearLabel="全部服务商"
          />
        </div>
        <div className="w-[200px]">
          <Label>模型</Label>
          <InlineCombobox
            options={Array.from(new Set([filters.model, ...filterOptions.models])).filter(Boolean).map((m) => ({ value: m, label: m }))}
            value={filters.model}
            onChange={(v) => setFilters({ ...filters, model: v })}
            placeholder="全部模型"
            searchPlaceholder="搜索模型..."
            emptyText="未找到模型"
            allowClear
            clearLabel="全部模型"
          />
        </div>
        {!isUserViewer && (
          <div className="w-[200px]">
            <Label>分组</Label>
            <InlineCombobox
              options={groups.map((g) => ({ value: String(g.id), label: g.name }))}
              value={filters.groupId}
              onChange={(v) => setFilters((prev) => ({ ...prev, groupId: v, userId: '', apiKeyId: '' }))}
              placeholder="全部分组"
              searchPlaceholder="搜索分组名..."
              emptyText="未找到分组"
              allowClear
              clearLabel="全部分组"
            />
          </div>
        )}
        {!isUserViewer && (
          <div className="w-[200px]">
            <Label>用户</Label>
            <InlineCombobox
              options={users.map((u) => ({ value: String(u.id), label: u.username, suffix: u.identifier || `#${u.id}` }))}
              value={filters.userId}
              onChange={(v) => setFilters({ ...filters, userId: v, apiKeyId: '' })}
              placeholder="全部用户"
              searchPlaceholder="搜索用户名..."
              emptyText="未找到用户"
              allowClear
              clearLabel="全部用户"
            />
          </div>
        )}
        {!isUserViewer && (
          <div className="w-[220px]">
            <Label>API 密钥</Label>
            <InlineCombobox
              options={apiKeys.map((k) => ({ value: String(k.id), label: k.name, suffix: k.keyPrefix }))}
              value={filters.apiKeyId}
              onChange={(v) => setFilters({ ...filters, apiKeyId: v })}
              placeholder="全部密钥"
              searchPlaceholder="搜索密钥名..."
              emptyText="未找到密钥"
              allowClear
              clearLabel="全部密钥"
            />
          </div>
        )}
        {!isUserViewer && (
          <div className="w-[200px]">
            <Label>应用</Label>
            <InlineCombobox
              options={apps.map((a) => ({ value: String(a.id), label: a.name }))}
              value={filters.appId}
              onChange={(v) => setFilters({ ...filters, appId: v })}
              placeholder="全部应用"
              searchPlaceholder="搜索应用名..."
              emptyText="未找到应用"
              allowClear
              clearLabel="全部应用"
            />
          </div>
        )}
        <div className="w-[220px]">
          <Label>请求路径</Label>
          <Input
            placeholder="/v1/chat/completions"
            value={filters.requestPath}
            onChange={(e) => setFilters({ ...filters, requestPath: e.target.value })}
          />
        </div>
        <div className="w-[220px]">
          <Label>UA</Label>
          <Input
            placeholder="curl/8"
            value={filters.userAgent}
            onChange={(e) => setFilters({ ...filters, userAgent: e.target.value })}
          />
        </div>
        <div>
          <Label>状态码</Label>
          <Input
            placeholder="200"
            className="w-24"
            value={filters.statusCode}
            onChange={(e) => setFilters({ ...filters, statusCode: e.target.value })}
          />
        </div>
        <div>
          <Label>用户标识</Label>
          <Input
            placeholder="user-123"
            value={filters.appUserId}
            onChange={(e) => setFilters({ ...filters, appUserId: e.target.value })}
          />
        </div>
        <div>
          <Label>功能标识</Label>
          <Input
            placeholder="chat"
            value={filters.featureId}
            onChange={(e) => setFilters({ ...filters, featureId: e.target.value })}
          />
        </div>
        <div>
          <Label htmlFor="hideArchived">归并</Label>
          <div className="flex items-center h-9">
            <input
              id="hideArchived"
              type="checkbox"
              checked={filters.hideArchived}
              onChange={(e) => setFilters({ ...filters, hideArchived: e.target.checked })}
              className="h-4 w-4 cursor-pointer"
            />
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Button onClick={() => load()}>
            <Search className="h-4 w-4 mr-2" />
            筛选
          </Button>
          <Button variant="outline" onClick={handleReset}>
            <RotateCcw className="h-4 w-4 mr-2" />
            重置
          </Button>
        </div>
      </div>

      {error && (
        <Card className="border-red-200">
          <CardContent className="flex items-center gap-3 p-4">
            <AlertTriangle className="h-5 w-5 text-red-500 shrink-0" />
            <p className="text-sm text-red-600">{error}</p>
            <Button variant="outline" size="sm" className="ml-auto shrink-0" onClick={() => load()} disabled={loading}>
              重试
            </Button>
          </CardContent>
        </Card>
      )}

      {/* ── KPI cards ─────────────────────────────────────────────────────── */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
        <StatCard
          title="总请求数"
          value={overview ? formatNumber(overview.totalRequests) : '0'}
          subtitle={overview ? `错误 ${formatNumber(overview.totalErrors)} · 平均延迟 ${Math.round(overview.avgLatencyMs)}ms` : undefined}
          icon={<MessageSquare className="h-6 w-6" />}
        />
        <StatCard
          title="总 Token 数"
          value={overview ? formatTokens(overview.totalTokens) : '0'}
          subtitle={overview ? `输入 ${formatTokens(overview.totalPromptTokens)} · 输出 ${formatTokens(overview.totalCompletionTokens)}` : undefined}
          icon={<BarChart3 className="h-6 w-6" />}
        />
        <StatCard
          title="缓存 Token"
          value={overview ? formatTokens(cacheTokens) : '0'}
          subtitle={
            overview && overview.totalTokens > 0
              ? `占比 ${((cacheTokens / overview.totalTokens) * 100).toFixed(1)}%`
              : '读取 + 写入'
          }
          icon={<Database className="h-6 w-6" />}
        />
        <StatCard
          title="错误率"
          value={overview ? formatPercent(overview.errorRate) : '0%'}
          subtitle={`${dateFrom ? dateFrom.slice(0, 10) : ''} ~ ${dateTo ? dateTo.slice(0, 10) : ''}`}
          icon={<AlertTriangle className="h-6 w-6" />}
        />
        {/* 预估费用:分币种小计(不折算)。dedicated(一对一)密钥原样透传、
            不走虚拟模型,后端 cost 查询恒排除其流量——常驻提示防口径误导;
            无任何价格配置时提示去模型页配置。 */}
        <StatCard
          title="预估费用"
          value={
            cost
              ? [
                  cost.totals.CNY > 0 ? `¥${formatCost(cost.totals.CNY)}` : null,
                  cost.totals.USD > 0 ? `$${formatCost(cost.totals.USD)}` : null,
                ]
                  .filter(Boolean)
                  .join(' + ') || '¥0'
              : '—'
          }
          subtitle={
            cost
              ? cost.byModel.length === 0 && cost.unpriced.length === 0
                ? '未配置模型价格'
                : [
                    '不含一对一密钥流量',
                    cost.unpriced.length > 0 ? `${cost.unpriced.length} 个模型未配置价格` : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')
              : undefined
          }
          icon={<Coins className="h-6 w-6" />}
        />
      </div>

      {/* ── Charts ────────────────────────────────────────────────────────── */}
      <Card>
        <CardHeader className="flex flex-row items-center justify-between space-y-0">
          <CardTitle>报表分析</CardTitle>
          {loading && <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />}
        </CardHeader>
        <CardContent>
          <Tabs defaultValue="trends">
            <TabsList>
              <TabsTrigger value="trends">趋势</TabsTrigger>
              <TabsTrigger value="model">模型分布</TabsTrigger>
              <TabsTrigger value="provider">服务商分布</TabsTrigger>
              <TabsTrigger value="status">状态码分布</TabsTrigger>
            </TabsList>

            <TabsContent value="trends" className="mt-4">
              <div className="flex justify-end mb-3">
                <Select value={granularity} onValueChange={(v) => handleGranularityChange(v as ReportGranularity)}>
                  <SelectTrigger className="w-[120px]"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="hour">按小时</SelectItem>
                    <SelectItem value="day">按天</SelectItem>
                    <SelectItem value="week">按周</SelectItem>
                    <SelectItem value="month">按月</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              {trends.length === 0 ? (
                <div className="flex items-center justify-center py-12">
                  <p className="text-sm text-muted-foreground">当前筛选下暂无趋势数据</p>
                </div>
              ) : (
                <TrendChart points={trends} granularity={granularity} />
              )}
              {/* 预估费用趋势(分币种,仅已配置价格的模型;一对一密钥流量不计入) */}
              {cost && cost.trends.length > 0 && (
                <div className="mt-6">
                  <div className="flex items-center justify-between mb-2">
                    <h4 className="text-sm font-medium text-muted-foreground">预估费用趋势</h4>
                    <span className="text-xs text-muted-foreground">不含一对一密钥流量</span>
                  </div>
                  <CostTrendChart points={cost.trends} granularity={granularity} />
                </div>
              )}
            </TabsContent>

            <TabsContent value="model" className="mt-4">
              <DistributionCharts data={modelData} metricLabel="Tokens" emptyHint="当前筛选下暂无模型数据" />
              {/* 模型费用明细:原币金额 + 用量构成。未计价模型不在表里,在下方提示;
                  一对一密钥原样透传不走虚拟模型,恒不参与计价(标题旁常驻提示)。 */}
              {cost && cost.byModel.length > 0 && (
                <div className="mt-6">
                  <div className="flex items-center justify-between mb-2">
                    <h4 className="text-sm font-medium text-muted-foreground">模型费用明细</h4>
                    <span className="text-xs text-muted-foreground">按虚拟模型价格估算 · 不含一对一密钥流量</span>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="border-b text-left text-muted-foreground">
                          <th className="py-2 pr-4 font-medium">模型</th>
                          <th className="py-2 pr-4 font-medium">预估费用</th>
                          <th className="py-2 pr-4 font-medium">请求数</th>
                          <th className="py-2 pr-4 font-medium">图片张数</th>
                          <th className="py-2 pr-4 font-medium">输入 Token</th>
                          <th className="py-2 pr-4 font-medium">输出 Token</th>
                          <th className="py-2 font-medium">缓存 Token</th>
                        </tr>
                      </thead>
                      <tbody>
                        {cost.byModel.map((m) => (
                          <tr key={m.model ?? 'unknown'} className="border-b last:border-0">
                            <td className="py-2 pr-4 font-mono text-xs">{m.model ?? '未知'}</td>
                            <td className="py-2 pr-4 font-medium">
                              {m.currency === 'CNY' ? '¥' : '$'}{formatCost(m.cost)}
                            </td>
                            <td className="py-2 pr-4">{formatNumber(m.totalRequests)}</td>
                            <td className="py-2 pr-4">{m.totalImages > 0 ? formatNumber(m.totalImages) : '—'}</td>
                            <td className="py-2 pr-4">{formatTokens(m.totalPromptTokens)}</td>
                            <td className="py-2 pr-4">{formatTokens(m.totalCompletionTokens)}</td>
                            <td className="py-2">
                              {formatTokens(m.totalCacheReadTokens + m.totalCacheCreationTokens)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  {cost.unpriced.length > 0 && (
                    <p className="mt-3 text-xs text-muted-foreground">
                      以下 {cost.unpriced.length} 个模型未配置价格、未计入费用：
                      {cost.unpriced.map((u) => u.model ?? '未知').join('、')}
                      （在「虚拟模型」页配置价格后计入）
                    </p>
                  )}
                </div>
              )}
            </TabsContent>

            <TabsContent value="provider" className="mt-4">
              <DistributionCharts data={providerData} metricLabel="Tokens" emptyHint="当前筛选下暂无服务商数据" />
            </TabsContent>

            <TabsContent value="status" className="mt-4">
              <DistributionCharts data={statusData} metricLabel="请求数" compact={false} emptyHint="当前筛选下暂无状态码数据" />
            </TabsContent>
          </Tabs>
        </CardContent>
      </Card>

      {/* Drill-down: carry the entity filters to /logs for row-level inspection. */}
      <div className="flex justify-end">
        <Button variant="outline" size="sm" onClick={() => router.push(`/logs?${buildLogQuery()}`)}>
          <FileText className="h-4 w-4 mr-2" />
          在日志中查看明细
        </Button>
      </div>
    </div>
  );
}

export default function ReportsPage() {
  return (
    <AppLayout>
      <Suspense
        fallback={
          <div className="flex items-center justify-center py-8">
            <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
          </div>
        }
      >
        <ReportsPageContent />
      </Suspense>
    </AppLayout>
  );
}
