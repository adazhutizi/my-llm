'use client';

import { useState, useEffect } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useAuth, isScopedViewer } from '@/lib/auth';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Separator } from '@/components/ui/separator';
import { QuotaProgressBar } from '@/components/quota-indicator';
import { QuotaConfigDialog } from '@/components/quota-config-dialog';
import {
  ChartIcon,
  KeyIcon,
  UsersIcon,
  AppIcon,
  ModelIcon,
  ProviderIcon,
  LogIcon,
  SettingsIcon,
  MenuIcon,
  CloseIcon,
  UserChartIcon,
  TagIcon,
  AdminIcon,
  AnalysisIcon,
  ReportIcon,
} from '@/components/icons';
import { LogOut, Loader2, Plug } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';

const navItems: {
  href: string;
  label: string;
  icon: LucideIcon;
  superAdminOnly?: boolean;
  userVisible?: boolean;
  groupAdminVisible?: boolean;
}[] = [
  // 概览对分组管理员可见（后端已放行 usage/overview、usage/trends、users、
  // user-groups 等数据端点并收口到辖组成员）；密钥登录（user）仍无概览。
  { href: '/', label: '概览', icon: ChartIcon, groupAdminVisible: true },
  { href: '/providers', label: '服务商', icon: ProviderIcon },
  { href: '/users', label: '用户管理', icon: UsersIcon },
  // 受限查看者可见：密钥登录只读自己名下、分组管理员只读所辖分组成员的密钥
  // 配置（后端强制范围 + GET-only）。
  { href: '/api-keys', label: 'API 密钥', icon: KeyIcon, userVisible: true },
  { href: '/models', label: '虚拟模型', icon: ModelIcon },
  { href: '/apps', label: '应用管理', icon: AppIcon },
  { href: '/app-users-usage', label: '用户用量', icon: UserChartIcon },
  { href: '/feature-usage', label: '功能用量', icon: TagIcon },
  // 受限查看者（密钥登录 role='user' / 分组管理员 role='group_admin'）仅可见
  // 报表分析与请求日志（后端 adminAuthMiddleware 白名单同一口径；此处只管
  // 菜单展示，访问控制以后端为准）。
  { href: '/reports', label: '报表分析', icon: ReportIcon, userVisible: true },
  { href: '/logs', label: '请求日志', icon: LogIcon, userVisible: true },
  { href: '/analysis', label: '智能分析', icon: AnalysisIcon },
  { href: '/settings', label: '系统设置', icon: SettingsIcon },
  // 对接密钥（sys_sk_ 静态令牌管理）：仅超级管理员可见——后端挂
  // superAdminGuard（普通 admin 403），且不在 VIEWER_ALLOWED（viewer 403）、
  // 不在 scope 清单（sys_sk_ 自身 403）。
  { href: '/api-tokens', label: '对接密钥', icon: Plug, superAdminOnly: true },
  { href: '/admins', label: '管理账户', icon: AdminIcon, superAdminOnly: true },
];

export function AppLayout({ children }: { children: React.ReactNode }) {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [quotaOpen, setQuotaOpen] = useState(false);
  const pathname = usePathname();
  const router = useRouter();
  const { user, isAuthenticated, isLoading, logout } = useAuth();
  // 受限查看者：密钥登录（role='user'，只读自己）与分组管理员
  // （role='group_admin'，只读所辖分组成员）——可见页面与只读 UI 同口径。
  const isUserViewer = isScopedViewer(user?.role);
  // 分组管理员额外可见概览页（数据端点已对其放行并收口到辖组成员）。
  const isGroupAdmin = user?.role === 'group_admin';

  // Strip basePath prefix for matching
  const currentPath = pathname.replace(/^\/dashboard/, '') || '/';

  // Auth guard: redirect to login if not authenticated
  useEffect(() => {
    if (!isLoading && !isAuthenticated) {
      router.replace('/login');
    }
  }, [isLoading, isAuthenticated, router]);

  // 受限查看者只能打开自己的可见页面——其余页面的数据端点对其 403，直接弹回
  // 落地页而非报错（与后端路由白名单互为镜像）。分组管理员多一个概览页且
  // 落地页是 `/`；密钥登录（user）落地 `/api-keys`（密钥管理与自助借调的
  // 主战场，2026-12 自 /reports 改）。
  useEffect(() => {
    if (isLoading || !isAuthenticated || !isUserViewer) return;
    const allowed =
      (isGroupAdmin && currentPath === '/') ||
      currentPath === '/reports' ||
      currentPath.startsWith('/reports/') ||
      currentPath.startsWith('/logs') ||
      currentPath.startsWith('/api-keys');
    if (!allowed) {
      router.replace(isGroupAdmin ? '/' : '/api-keys');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoading, isAuthenticated, isUserViewer, isGroupAdmin, pathname]);

  const currentPage = navItems.find((item) => {
    if (item.href === '/') return currentPath === '/';
    return currentPath.startsWith(item.href);
  });

  function handleLogout() {
    logout();
    router.replace('/login');
  }

  // Show loading state while checking auth
  if (isLoading) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
      </div>
    );
  }

  // Don't render content if not authenticated (will redirect)
  if (!isAuthenticated) {
    return null;
  }

  return (
    <div className="flex h-screen overflow-hidden bg-background">
      {/* Mobile overlay */}
      {sidebarOpen && (
        <div
          className="fixed inset-0 z-30 bg-black/50 lg:hidden"
          onClick={() => setSidebarOpen(false)}
        />
      )}

      {/* Sidebar */}
      <aside
        className={cn(
          'fixed inset-y-0 left-0 z-40 flex w-64 flex-col bg-gray-900 transition-transform duration-200 lg:static lg:translate-x-0',
          sidebarOpen ? 'translate-x-0' : '-translate-x-full',
        )}
      >
        <div className="flex h-16 items-center gap-2 px-6">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary text-primary-foreground font-bold text-sm">
            L
          </div>
          <span className="text-lg font-semibold text-white">LLM Gateway</span>
        </div>

        <nav className="mt-4 flex-1 space-y-1 px-3">
          {navItems.map((item) => {
            if (item.superAdminOnly && user?.role !== 'super_admin') return null;
            // 受限查看者：仅展示 userVisible 项（与后端路径白名单同口径）；
            // 分组管理员额外展示 groupAdminVisible 项（概览）。
            if (isUserViewer && !(item.userVisible || (isGroupAdmin && item.groupAdminVisible))) {
              return null;
            }

            const isActive = item.href === '/'
              ? currentPath === '/'
              : currentPath.startsWith(item.href);

            return (
              <Link
                key={item.href}
                href={item.href}
                onClick={() => setSidebarOpen(false)}
                className={cn(
                  'flex items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium transition-colors',
                  isActive
                    ? 'bg-gray-800 text-white'
                    : 'text-gray-400 hover:bg-gray-800/50 hover:text-gray-200',
                )}
              >
                <item.icon className="h-5 w-5" />
                {item.label}
              </Link>
            );
          })}
        </nav>

        <Separator className="bg-gray-800" />
        <div className="p-4 space-y-3">
          {/* 用户信息块。密钥登录（role='user'）：下方展示自己账号的今日配额
              进度条，整块可点弹出「配额信息」只读对话框（同用户管理页配额
              对话框；后端 quotas/rate-limits 的 users 类型已收口到仅自己）。 */}
          {user?.role === 'user' ? (
            <button
              type="button"
              onClick={() => setQuotaOpen(true)}
              className="w-full space-y-2 rounded-lg px-2 py-2 text-left transition-colors hover:bg-gray-800/60"
              title="查看账号配额（今日/本月用量与限额）"
            >
              <div className="flex items-center gap-2">
                <div className="h-8 w-8 rounded-full bg-primary/20 flex items-center justify-center text-primary text-sm font-medium">
                  {user.username?.charAt(0).toUpperCase() || 'A'}
                </div>
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium text-gray-200 truncate">{user.username || 'Admin'}</p>
                  <p className="text-xs text-gray-500">用户 · {user.identifier ?? ''}</p>
                </div>
              </div>
              <QuotaProgressBar type="users" id={user.id} />
            </button>
          ) : (
            <div className="flex items-center gap-2">
              <div className="h-8 w-8 rounded-full bg-primary/20 flex items-center justify-center text-primary text-sm font-medium">
                {user?.username?.charAt(0).toUpperCase() || 'A'}
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-sm font-medium text-gray-200 truncate">{user?.username || 'Admin'}</p>
                <p className="text-xs text-gray-500">
                  {user?.role === 'group_admin'
                    ? '分组管理员'
                    : user?.role === 'super_admin'
                      ? '超级管理员'
                      : '管理员'}
                </p>
              </div>
            </div>
          )}
          <button
            onClick={handleLogout}
            className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-sm text-gray-400 hover:bg-gray-800 hover:text-gray-200 transition-colors"
          >
            <LogOut className="h-4 w-4" />
            退出登录
          </button>
        </div>
        {user?.role === 'user' && (
          <QuotaConfigDialog
            open={quotaOpen}
            onOpenChange={setQuotaOpen}
            type="user"
            id={user.id}
            label={`用户 · ${user.identifier ?? ''}`}
            readOnly
          />
        )}
      </aside>

      {/* Main content */}
      <div className="flex flex-1 flex-col overflow-hidden">
        {/* Header */}
        <header className="flex h-16 items-center justify-between border-b bg-white px-6">
          <Button
            variant="ghost"
            size="icon"
            className="lg:hidden"
            onClick={() => setSidebarOpen(!sidebarOpen)}
          >
            {sidebarOpen ? <CloseIcon className="h-5 w-5" /> : <MenuIcon className="h-5 w-5" />}
          </Button>

          <h1 className="text-lg font-semibold">{currentPage?.label || '控制台'}</h1>

          <div className="flex items-center gap-3">
            <div className="h-8 w-8 rounded-full bg-primary/10 flex items-center justify-center text-primary text-sm font-medium">
              {user?.username?.charAt(0).toUpperCase() || 'A'}
            </div>
          </div>
        </header>

        {/* Page content */}
        <main className="flex-1 overflow-y-auto p-6">{children}</main>
      </div>
    </div>
  );
}
