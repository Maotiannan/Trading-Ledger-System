import { buildDashboardOutstandingSnapshot } from '@/lib/dashboard-customer-outstanding';

const receipt = (usd: number, status: string) => ({ usd, status });

const order = (
  id: string,
  orderNo: string,
  customerId: string | null,
  amount: number,
  receipts: Array<{ usd: number; status: string }>,
) => ({
  id,
  orderNo,
  customerId,
  customerName: customerId ? 'Alpha Buyer' : null,
  customerMark: customerId ? 'AB' : null,
  amount,
  orderBalance: amount,
  receipts,
});

const invoice = (
  id: string,
  releaseDate: string | null,
  orders: ReturnType<typeof order>[],
) => ({
  id,
  invNo: id,
  releaseDate: releaseDate ? new Date(releaseDate) : null,
  orders,
});

describe('buildDashboardOutstandingSnapshot', () => {
  it('uses settled amounts for released invoice lines and reminders, but raw balances for cache checks', () => {
    const settled={...order('s','S','a',100,[receipt(99.65,'RECEIVED')]),
      settlements:[{kind:'ORDER',amount:0.35,customerId:'a'}]};
    const open=order('o','O','b',20,[]);
    for(const sendable of [true,false]) {
      const view=buildDashboardOutstandingSnapshot([invoice('i','2026-12-01',[settled,open])],Date.now(),undefined,sendable);
      expect(view.orderBalances.get('s')).toBe(0.35);
      expect(view.unpaidTotal).toBe(20);
      expect(view.releasedInvoices[0].orders.map(r=>r.outstanding)).toEqual([20,0]);
      expect(view.customerOutstanding.map(c=>c.customerId)).toEqual(['b']);
    }
  });
  it('excludes only pending residuals for reminders, not dashboards or approved shares',()=>{
    const item={...order('pending','KEEP-01','a',3000,[receipt(500,'RECEIVED')]),relocations:[
     {customerId:'b',customer:{mark:'B'},amount:800,payments:[]},
     {customerId:'b',customer:{mark:'B'},amount:1200,pendingMode:'PART',payments:[{amount:500}]}]};
    const invoices=[invoice('INV','2026-10-01',[item])];
    const all=buildDashboardOutstandingSnapshot(invoices);
    expect(all.customerOutstanding.find(c=>c.customerId==='b')?.orders[0]).toMatchObject({outstanding:1500,pendingDue:700});
    const sendable=buildDashboardOutstandingSnapshot(invoices,Date.now(),undefined,true);
    expect(sendable.customerOutstanding.map(c=>[c.customerId,c.totalOutstanding])).toEqual([['a',1000],['b',800]]);
  });
  it('splits outstanding once and retains the release date, not the relocation date',()=>{
    const row={...order('o','ORIGINAL-1','a',3000,[receipt(500,'RECEIVED')]),relocations:[
      {customerId:'b',customer:{mark:'B',ownerId:'other'},amount:2000,createdAt:new Date('2026-12-01'),payments:[{amount:500}]}
    ]};
    const result=buildDashboardOutstandingSnapshot([invoice('INV','2026-10-01',[row])],Date.parse('2026-12-17'));
    expect(result.outstandingTotals.released).toBe(2500);
    expect(result.customerOutstanding.map(c=>[c.customerId,c.totalOutstanding,c.orders[0].daysSinceRelease])).toEqual([['b',1500,77],['a',1000,77]]);
    expect(result.releasedInvoices[0].orders).toHaveLength(1);
    for (const date of [null, '2026-10-01']) {
      const admin = buildDashboardOutstandingSnapshot([invoice('INV',date,[row])],Date.now(),{id:'branch',role:'ADMIN',readIds:['branch']});
      expect(admin.customerOutstanding.some(c=>c.customerId==='b')).toBe(false);
      const restricted = buildDashboardOutstandingSnapshot([invoice('INV',date,[row])],Date.now(),{id:'sales',role:'SALES'});
      expect(restricted.customerOutstanding.map(c=>c.customerId)).toEqual(['a']);
      expect(restricted.outstandingTotals[date?'released':'inTransit']).toBe(2500);
      expect(restricted.unpaidTotal).toBe(2500);
    }
  });

  it('does not merge different customer identities sharing a business label', () => {
    const customer = { orderName: 'SAME', mark: 'SAME', orderNames: [] };
    const rows = [
      { ...order('o1', 'SAME-01', 'c1', 100, []), customer },
      { ...order('o2', 'SAME-02', 'c2', 200, []), customer },
    ];
    const groups = buildDashboardOutstandingSnapshot([invoice('INV', null, rows)]).customerOutstanding;
    expect(groups).toHaveLength(2);
    expect(groups).toEqual(expect.arrayContaining([
      expect.objectContaining({ customerId: 'c1', customerLabel: 'SAME', totalOutstanding: 100 }),
      expect.objectContaining({ customerId: 'c2', customerLabel: 'SAME', totalOutstanding: 200 }),
    ]));
  });
  it('does not revive a historical mark when the linked customer cleared it', () => {
    const row = { ...order('o1', 'AB-01', 'customer-1', 100, []), customerMark: 'OLD MARK',
      customer: { mark: '', orderName: '', orderNames: [] } };
    expect(buildDashboardOutstandingSnapshot([invoice('INV', null, [row])]).customerOutstanding[0])
      .toMatchObject({ customerLabel: '-', customerMark: '' });
  });
  it('uses current customer business names regardless of source text or order traversal', () => {
    const customer = { mark: 'CURRENT MARK', orderName: 'ALPHA', orderNames: [{ orderName: 'ALT' }, { orderName: 'alpha' }] };
    const first = { ...order('o1', 'ALPHA-01', 'customer-1', 100, []), customerName: 'Person Name', customer };
    const second = { ...order('o2', 'ALT-02', 'customer-1', 200, []), customerName: 'Company Ltd', customer };
    for (const rows of [[first, second], [second, first]]) {
      const result = buildDashboardOutstandingSnapshot([invoice('INV', null, rows)]).customerOutstanding;
      expect(result).toEqual([expect.objectContaining({ customerLabel: 'ALPHA / ALT', customerMark: 'CURRENT MARK', totalOutstanding: 300 })]);
    }
  });

  it('uses live balances for customer totals and released/in-transit subtotals', () => {
    const snapshot = buildDashboardOutstandingSnapshot([
      invoice('INV-1', '2026-08-01T00:00:00.000Z', [
        order('order-1', 'AB-01', 'customer-1', 1000, [receipt(250, 'RECEIVED')]),
      ]),
      invoice('INV-2', null, [
        order('order-2', 'AB-02', 'customer-1', 500, [receipt(100, 'SIGNING_PENDING')]),
      ]),
    ], Date.parse('2026-08-24T00:00:00.000Z'));

    expect(snapshot.unpaidTotal).toBe(1250);
    expect(snapshot.orderBalances).toEqual(new Map([
      ['order-1', 750],
      ['order-2', 500],
    ]));
    expect(snapshot.customerOutstanding).toEqual([
      expect.objectContaining({
        customerId: 'customer-1',
        customerKey: 'customer:customer-1',
        totalOutstanding: 1250,
        statusSubtotals: { released: 750, inTransit: 500 },
      }),
    ]);
    expect(snapshot.releasedInvoices).toEqual([
      expect.objectContaining({
        invNo: 'INV-1',
        outstanding: 750,
        daysSinceRelease: 23,
      }),
    ]);
  });

  it('keeps an explicit null customer id for invalid unbound outstanding rows', () => {
    const snapshot = buildDashboardOutstandingSnapshot([
      invoice('INV-3', null, [
        order('order-unbound', 'UNKNOWN-01', null, 300, []),
      ]),
    ], Date.parse('2026-08-24T00:00:00.000Z'));

    expect(snapshot.customerOutstanding).toEqual([
      expect.objectContaining({
        customerId: null,
        customerKey: 'order:order-unbound',
        customerLabel: 'UNKNOWN-01',
        customerMark: 'UNKNOWN-01',
        totalOutstanding: 300,
      }),
    ]);
  });
});
