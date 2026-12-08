'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, useTransition } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { useStore } from '@/lib/store';
import { useTranslations } from 'next-intl';
import { useLocaleSwitch } from '@/components/providers/locale-provider';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Sheet, SheetContent, SheetDescription, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import { apiCall, useUiText } from '@/components/workspace/shared';
import { getWorkspacePath, getWorkspaceViewFromPath } from '@/components/workspace/routes';
import { prefetchWorkspaceView } from '@/components/workspace/navigation/prefetch';
import {
  LogOut, Users, FileText, Receipt, FileSpreadsheet,
  Building2, Trash2, LayoutDashboard, Settings, PanelLeftClose, PanelLeftOpen, Loader2, ClipboardList, Mail, Menu, Monitor
} from 'lucide-react';

const SIDEBAR_COLLAPSED_STORAGE_KEY = 'muledger-sidebar-collapsed';
const mobileQuery = '(width < 768px)';
const wideQuery = '(width >= 1440px)';
type SidebarPreference = 'auto' | 'expanded' | 'collapsed';
type WorkspaceViewport = 'mobile' | 'compact' | 'wide';

function currentViewport(): WorkspaceViewport {
  if (window.matchMedia(mobileQuery).matches) return 'mobile';
  return window.matchMedia(wideQuery).matches ? 'wide' : 'compact';
}

function subscribeToViewport(listener: () => void) {
  const queries = [window.matchMedia(mobileQuery), window.matchMedia(wideQuery)];
  for (const query of queries) query.addEventListener('change', listener);
  return () => { for (const query of queries) query.removeEventListener('change', listener); };
}

function readSidebarPreference(): SidebarPreference {
  if (typeof window === 'undefined') return 'auto';
  const value = window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY);
  // Preserve the existing explicit preference and its meaning on rollback.
  return value === '1' ? 'collapsed' : value === '0' ? 'expanded' : 'auto';
}

function MobileWorkspaceNav({ title, openLabel, navigationLabel, description, language, renderMenu, logout }: {
  title: string;
  openLabel: string;
  navigationLabel: string;
  description: string;
  language: React.ReactNode;
  renderMenu: (onNavigate: () => void) => React.ReactNode;
  logout: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const titleRef = useRef<HTMLHeadingElement>(null);
  return (
    <header data-testid="workspace-mobile-bar" className="flex min-w-0 shrink-0 items-center gap-2 border-b bg-background px-3 py-2">
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetTrigger asChild>
          <Button type="button" variant="outline" size="icon" aria-label={openLabel}><Menu aria-hidden="true" /></Button>
        </SheetTrigger>
        <SheetContent side="left" className="gap-0 overflow-hidden" onOpenAutoFocus={(event) => {
          event.preventDefault();
          titleRef.current?.focus();
        }}>
          <SheetTitle ref={titleRef} tabIndex={-1} className="p-4 pe-12 outline-none">{navigationLabel}</SheetTitle>
          <SheetDescription className="sr-only">{description}</SheetDescription>
          {renderMenu(() => setOpen(false))}
          <div className="shrink-0 border-t p-3">{logout}</div>
        </SheetContent>
      </Sheet>
      <span className="min-w-0 flex-1 truncate font-semibold">{title}</span>
      {language}
    </header>
  );
}

export function Sidebar() {
  const t = useTranslations('sidebar');
  const tCommon = useTranslations('common');
  const tx = useUiText();
  const { locale, switchLocale } = useLocaleSwitch();
  const pathname = usePathname();
  const router = useRouter();
  const { user, setCurrentView, navigationPendingView, setNavigationPendingView, setUser } = useStore();
  const viewport = useSyncExternalStore(subscribeToViewport, currentViewport, (): WorkspaceViewport => 'wide');
  const [preference, setPreference] = useState(readSidebarPreference);
  const collapsed = preference === 'auto' ? viewport === 'compact' : preference === 'collapsed';
  const changePreference = (next: SidebarPreference) => {
    if (next === 'auto') window.localStorage.removeItem(SIDEBAR_COLLAPSED_STORAGE_KEY);
    else window.localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, next === 'collapsed' ? '1' : '0');
    setPreference(next);
  };
  const [, startNavigationTransition] = useTransition();
  const activeView = getWorkspaceViewFromPath(pathname);

  useEffect(() => {
    setCurrentView(activeView === 'users' ? 'settings' : activeView);
  }, [activeView, setCurrentView]);

  useEffect(() => {
    setNavigationPendingView(null);
  }, [pathname, setNavigationPendingView]);

  const handleLogout = async () => {
    await apiCall('auth', {
      method: 'POST',
      body: JSON.stringify({ action: 'logout' }),
    });
    setUser(null);
    router.push('/');
  };

  const menuItems = useMemo(() => ([
    { id: 'dashboard' as const, label: t('dashboard'), icon: LayoutDashboard },
    { id: 'invoices' as const, label: t('invoices'), icon: FileText },
    { id: 'orders' as const, label: tx('订单管理', 'Orders'), icon: ClipboardList },
    { id: 'receipts' as const, label: t('receipts'), icon: Receipt },
    { id: 'details' as const, label: t('details'), icon: FileSpreadsheet },
    { id: 'swifts' as const, label: t('swifts'), icon: Building2 },
    { id: 'notifications' as const, label: tx('通知管理', 'Notifications'), icon: Mail, adminOnly: true },
    { id: 'deletions' as const, label: t('deletions'), icon: Trash2, managerOnly: true },
    { id: 'customers' as const, label: tx('客户管理', 'Customers'), icon: Users, managerOnly: true },
    { id: 'settings' as const, label: t('settings'), icon: Settings },
  ]), [t, tx]);
  const isManager = user?.role === 'ADMIN' || user?.role === 'SALES';
  const isAdmin = user?.role === 'ADMIN';
  const visibleMenuItems = useMemo(
    () => menuItems.filter((item) => (
      !(item.managerOnly && !isManager) && !(item.adminOnly && !isAdmin)
    )),
    [isAdmin, isManager, menuItems],
  );

  const prefetchMenuItem = useCallback((view: ReturnType<typeof getWorkspaceViewFromPath>) => {
    prefetchWorkspaceView(router, view, { isManager, isAdmin });
  }, [isAdmin, isManager, router]);

  const handleNavigate = useCallback((view: ReturnType<typeof getWorkspaceViewFromPath>) => {
    const targetPath = getWorkspacePath(view);
    if (view === activeView || targetPath === pathname) {
      setNavigationPendingView(null);
      return;
    }
    setNavigationPendingView(view);
    prefetchMenuItem(view);
    startNavigationTransition(() => {
      router.push(targetPath);
    });
  }, [activeView, pathname, prefetchMenuItem, router, setNavigationPendingView]);

  const nextLanguage = locale === 'zh' ? 'en' : 'zh';
  const languageLabel = nextLanguage === 'en' ? tx('切换到英文', 'Switch to English') : tx('切换到中文', 'Switch to Chinese');
  const compactLanguage = (
    <Button type="button" size="icon" variant="outline" className="shrink-0" aria-label={languageLabel} title={languageLabel}
      onClick={() => switchLocale(nextLanguage)}>
      {nextLanguage === 'en' ? 'EN' : '中文'}
    </Button>
  );

  const renderMenu = (collapsed: boolean, onNavigate?: () => void) => (
      <nav data-testid="workspace-sidebar-nav" aria-label={tx('工作区导航', 'Workspace navigation')} className="min-h-0 flex-1 overflow-y-auto p-2">
        {visibleMenuItems.map((item) => {
          const itemPending = navigationPendingView === item.id;
          return (
            <Button
              key={item.id}
              variant={activeView === item.id || itemPending ? 'secondary' : 'ghost'}
              className={`w-full mb-1 transition-all duration-150 ${collapsed ? 'justify-center px-0' : 'justify-start'} ${itemPending ? 'scale-[0.99] ring-1 ring-black/10' : ''}`}
              onMouseEnter={() => prefetchMenuItem(item.id)}
              onFocus={() => prefetchMenuItem(item.id)}
              onClick={() => { onNavigate?.(); handleNavigate(item.id); }}
              aria-label={item.label}
              aria-current={activeView === item.id ? 'page' : undefined}
              title={item.label}
              data-testid={`sidebar-nav-${item.id}`}
            >
              {itemPending ? (
                <Loader2 className={`h-4 w-4 animate-spin ${collapsed ? '' : 'mr-2'}`} />
              ) : (
                <item.icon className={`h-4 w-4 ${collapsed ? '' : 'mr-2'}`} />
              )}
              {!collapsed && (
                <>
                  <span>{item.label}</span>
                  {itemPending && (
                    <span className="ml-auto text-[11px] text-gray-500">
                      {tx('打开中', 'Opening')}
                    </span>
                  )}
                </>
              )}
            </Button>
          );
        })}
      </nav>
  );

  const renderLogout = (collapsed: boolean) => (
    <Button variant="outline" className={`w-full ${collapsed ? 'justify-center px-0' : ''}`} onClick={handleLogout}
      title={tCommon('logout')} aria-label={tCommon('logout')}>
      <LogOut className={`h-4 w-4 ${collapsed ? '' : 'mr-2'}`} aria-hidden="true" />
      {!collapsed && tCommon('logout')}
    </Button>
  );

  if (viewport === 'mobile') {
    return (
      <MobileWorkspaceNav
        title={tCommon('appName')}
        openLabel={tx('打开导航', 'Open navigation')}
        navigationLabel={tx('工作区导航', 'Workspace navigation')}
        description={tx('选择页面进入工作区。', 'Choose a page in the workspace.')}
        language={compactLanguage}
        renderMenu={(close) => renderMenu(false, close)}
        logout={renderLogout(false)}
      />
    );
  }

  const toggleLabel = collapsed ? tx('展开侧边栏', 'Expand Sidebar') : tx('收起侧边栏', 'Collapse Sidebar');
  const autoLabel = tx('跟随屏幕自动适配', 'Follow screen size');

  return (
    <aside data-testid="workspace-sidebar" data-nav-mode={collapsed ? 'collapsed' : 'expanded'}
      className={`sticky top-0 flex h-dvh max-h-dvh shrink-0 flex-col overflow-hidden border-r bg-white dark:bg-gray-800 ${collapsed ? 'w-16' : 'w-64'}`}>
      <div className={`flex shrink-0 border-b ${collapsed ? 'flex-col items-center gap-1 p-2' : 'items-start justify-between gap-2 p-3'}`}>
        {collapsed ? <div className="text-xs font-semibold tracking-wide">MU</div> : (
          <div className="min-w-0">
            <h1 className="text-xl font-bold">{tCommon('appName')}</h1>
            <p className="mt-1 truncate text-sm text-gray-500" title={user?.name || user?.email}>{user?.name || user?.email}</p>
            <Badge variant={isAdmin ? 'default' : isManager ? 'outline' : 'secondary'} className="mt-1">
              {isAdmin ? tCommon('admin') : isManager ? 'SALES' : tCommon('user')}
            </Badge>
          </div>
        )}
        <div className="flex shrink-0 flex-col items-center gap-1">
          <Button size="icon" variant="ghost" type="button" title={toggleLabel} aria-label={toggleLabel}
            onClick={() => changePreference(collapsed ? 'expanded' : 'collapsed')}>
            {collapsed ? <PanelLeftOpen aria-hidden="true" /> : <PanelLeftClose aria-hidden="true" />}
          </Button>
          {preference !== 'auto' && <Button size="icon" variant="ghost" type="button" title={autoLabel} aria-label={autoLabel}
            onClick={() => changePreference('auto')}><Monitor aria-hidden="true" /></Button>}
        </div>
      </div>
      {collapsed ? <div className="flex shrink-0 justify-center border-b py-2">{compactLanguage}</div> : (
        <div className="shrink-0 border-b px-3 py-2">
          <p className="mb-2 text-xs text-gray-500">{t('language')}</p>
          <div className="grid grid-cols-2 gap-2">
            <Button size="sm" variant={locale === 'zh' ? 'default' : 'outline'} onClick={() => switchLocale('zh')} aria-pressed={locale === 'zh'}>
              {tx('中文', 'Chinese')}
            </Button>
            <Button size="sm" variant={locale === 'en' ? 'default' : 'outline'} onClick={() => switchLocale('en')} aria-pressed={locale === 'en'}>
              English
            </Button>
          </div>
        </div>
      )}
      {renderMenu(collapsed)}
      <div className="shrink-0 border-t p-3">{renderLogout(collapsed)}</div>
    </aside>
  );
}
