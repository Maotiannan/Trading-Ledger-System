'use client';

import { fireEvent, render, screen } from '@testing-library/react';
import { Sidebar } from './sidebar';

const mockPush = jest.fn();
const mockPrefetch = jest.fn();
let mockRole: 'ADMIN' | 'SALES' | 'USER' = 'ADMIN';
let mockWidth = 1600;

jest.mock('next/navigation', () => ({
  usePathname: () => '/dashboard',
  useRouter: () => ({ push: mockPush, prefetch: mockPrefetch }),
}));

jest.mock('next-intl', () => ({
  useLocale: () => 'en',
  useTranslations: () => (key: string) => key,
}));

jest.mock('@/lib/store', () => ({
  useStore: () => ({
    user: { id: 'admin-1', email: 'admin@example.com', name: 'Admin', role: mockRole },
    setCurrentView: jest.fn(),
    setNavigationPendingView: jest.fn(),
    setUser: jest.fn(),
  }),
}));

jest.mock('@/components/workspace/navigation/prefetch', () => ({
  prefetchWorkspaceView: jest.fn(),
}));

describe('Sidebar', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRole = 'ADMIN';
    mockWidth = 1600;
    Object.defineProperty(window, 'matchMedia', { configurable: true, value: (media: string) => ({
      matches: media.includes('768px') ? mockWidth < 768 : mockWidth >= 1440,
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    }) });
    window.localStorage.removeItem('muledger-sidebar-collapsed');
  });

  it('stays pinned to the left viewport while the main workspace scrolls', () => {
    render(<Sidebar />);

    const sidebar = screen.getByTestId('workspace-sidebar');
    expect(sidebar).toHaveClass('sticky');
    expect(sidebar).toHaveClass('top-0');
    expect(sidebar).toHaveClass('h-dvh');
    expect(sidebar).toHaveClass('shrink-0');
    expect(screen.getByTestId('workspace-sidebar-nav')).toHaveClass('overflow-y-auto');
  });

  it('preserves the collapsed preference on remount', () => {
    const view = render(<Sidebar />);
    fireEvent.click(screen.getByTitle('Collapse Sidebar'));
    expect(screen.getByText('MU')).toBeInTheDocument();
    view.unmount();
    render(<Sidebar />);
    expect(screen.getByText('MU')).toBeInTheDocument();
    fireEvent.click(screen.getByTitle('Expand Sidebar'));
    expect(screen.queryByText('MU')).not.toBeInTheDocument();
  });

  it('defaults to the compact rail, honors an explicit expansion and can return to auto', () => {
    mockWidth = 1024;
    render(<Sidebar />);
    const sidebar = screen.getByTestId('workspace-sidebar');
    expect(sidebar).toHaveAttribute('data-nav-mode', 'collapsed');
    expect(screen.getByRole('button', { name: 'Switch to Chinese' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Expand Sidebar' }));
    expect(sidebar).toHaveAttribute('data-nav-mode', 'expanded');
    expect(localStorage.getItem('muledger-sidebar-collapsed')).toBe('0');
    fireEvent.click(screen.getByRole('button', { name: 'Follow screen size' }));
    expect(sidebar).toHaveAttribute('data-nav-mode', 'collapsed');
    expect(localStorage.getItem('muledger-sidebar-collapsed')).toBeNull();
  });

  it('shows and opens Notification Management for ADMIN', () => {
    render(<Sidebar />);

    fireEvent.click(screen.getByTestId('sidebar-nav-notifications'));

    expect(mockPush).toHaveBeenCalledWith('/notifications');
  });

  it.each(['SALES', 'USER'] as const)('does not show Notification Management for %s', (role) => {
    mockRole = role;
    render(<Sidebar />);

    expect(screen.queryByTestId('sidebar-nav-notifications')).not.toBeInTheDocument();
    expect(screen.queryByTestId('sidebar-nav-emails')).not.toBeInTheDocument();
    expect(screen.queryByTestId('sidebar-nav-whatsapp')).not.toBeInTheDocument();
  });
});
