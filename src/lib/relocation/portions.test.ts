import { distribute, portions, type Move } from './portions';
import { toDecimal } from '../money';

const moves = [2000, 1000, 3000].map((n, i) => ({
  id: String(i),
  customerId: 'new',
  amount: toDecimal(n),
  payments: [],
})) as unknown as Move[];
test('allocate one receipt across independent moves in chronological order', () => {
  const r = distribute(moves, 'new', 2500);
  expect(r.rows.map((p) => [p.relocationId, p.amount.toNumber()])).toEqual([
    ['0', 2000],
    ['1', 500],
  ]);
  expect(r.remainder.toNumber()).toBe(0);
});
test('a surplus cannot pay another customer', () => {
  const result = distribute(moves, 'new', '7000.01');
  expect(result.remainder.toFixed(2)).toBe('1000.01');
  const relocated = moves.map((m) => ({
    ...m,
    payments: [{ receiptId: 'r', allocationId: null, kind: 'PAYMENT', amount: m.amount }],
  }));
  const shares = portions({ customerId: 'original', amount: 7000, relocations: relocated }, 1000);
  expect(shares.map((s) => s.due.toNumber())).toEqual([1000, 0]);
});
