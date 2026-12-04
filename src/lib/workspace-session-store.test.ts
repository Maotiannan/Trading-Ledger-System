jest.mock('@/components/workspace/shared', () => jest.requireActual('@/components/workspace/api/client'));

import { peekPrefetchedApiResult, rememberPrefetchedApiResult } from '@/components/workspace/api/client';
import { useStore } from '@/lib/store';

it('retains the same account state but clears business lists before publishing a different account', () => {
  const accountA = { id: 'scope-a', email: 'a@example.test', name: null, role: 'ADMIN' as const };
  const accountB = { id: 'scope-b', email: 'b@example.test', name: null, role: 'SALES' as const };
  const { setUser } = useStore.getState();
  setUser(accountA);
  const list = [{ id: 'a-invoice' }] as ReturnType<typeof useStore.getState>['invoices'];
  useStore.setState({ invoices: list, users: [accountA] });
  rememberPrefetchedApiResult('invoice', { data: list });
  setUser({ ...accountA, name: 'Updated' });
  expect(useStore.getState().invoices).toEqual(list);
  expect(peekPrefetchedApiResult('invoice')).not.toBeNull();
  const seen = jest.fn();
  const unsubscribe = useStore.subscribe(state => {
    if (state.user?.id === accountB.id) seen(state.invoices, state.users, peekPrefetchedApiResult('invoice'));
  });
  try {
    setUser(accountB);
    expect(seen).toHaveBeenCalledWith([], [], null);
  } finally {
    unsubscribe();
    setUser(null);
  }
});
