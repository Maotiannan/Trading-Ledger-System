import type { DbTransactionClient as Tx } from '../transaction';
import { readPolicy } from './policy';
import { applyAdjustments, planAdjustments } from './reconcile';

// Observe both ends of a move. Reconcile only after all allocation releases,
// replacements and approvals have finished, under the original financial mutex.
const columns = {
  user: ['id', 'role', 'level', 'parentId'],
  order: ['id'],
  receipt: ['id', 'orderId'],
  prepaymentCredit: ['id'],
  prepaymentAllocation: ['orderId', 'creditId'],
  receiptFunding: ['id', 'originalOrderId'],
  orderRelocation: ['orderId'],
  orderPaymentAttribution: ['orderId'],
  orderRelocationRequest: ['orderId'],
  balanceTransfer: ['fromOrderId', 'toOrderId'],
  prepaymentPlan: ['invoiceBatchId'],
  receiptEditRequest: ['receiptId'],
  detailEditRequest: ['detailId'],
  deletionRequest: ['targetType', 'targetId'],
  customer: ['id'],
};
type Model = keyof typeof columns;
type Row = Record<string, unknown>;
function put(set: Set<string>, val: unknown) {
  if (typeof val === 'string') set.add(val);
  else if (val && typeof val === 'object' && 'set' in val && typeof val.set === 'string') set.add(val.set);
}
export class SettlementWrites {
  orders = new Set<string>();
  credits = new Set<string>();
  private receipts = new Set<string>();
  private details = new Set<string>();
  private funding = new Set<string>();
  private batches = new Set<string>();
  private customers = new Set<string>();
  private movedOwners = new Set<string>();

  tracks(name: PropertyKey): name is Model {
    return Object.hasOwn(columns, name);
  }

  private remember(name: Model, row: Row) {
    if (name === 'order') put(this.orders, row.id);
    if (name === 'receipt') put(this.receipts, row.id);
    if (name === 'customer') put(this.customers, row.id);
    if (name === 'receiptFunding') put(this.funding, row.id);
    if (name === 'prepaymentCredit') put(this.credits, row.id);
    if (name === 'prepaymentPlan') put(this.batches, row.invoiceBatchId);
    if (name === 'deletionRequest') {
      if (row.targetType === 'DETAIL') put(this.details, row.targetId);
      if (row.targetType === 'RECEIPT') put(this.receipts, row.targetId);
    }
    put(this.details, row.detailId);
    put(this.receipts, row.receiptId);
    put(this.credits, row.creditId);
    for (const id of [row.orderId, row.originalOrderId, row.fromOrderId, row.toOrderId]) put(this.orders, id);
  }

  async before(tx: Tx, name: Model, method: string, args: Row, values: Row[]) {
    if (name === 'user') {
      if (method !== 'update' || !values.some((d) => 'parentId' in d || 'role' in d || 'level' in d))
        return false;
      const user = await tx.user.findUnique({
        where: args.where as { id: string },
        select: { id: true, parentId: true, level: true, role: true },
      });
      if (
        user &&
        values.some((d) =>
          ['role', 'level', 'parentId'].some((key) => key in d && d[key] !== user[key as keyof typeof user]),
        )
      )
        this.movedOwners.add(user.id);
      return false;
    }
    if (name === 'customer' && !values.some((d) => 'ownerId' in d)) return false;
    if (
      name === 'order' &&
      method.startsWith('update') &&
      !values.some((v) =>
        [
          'amount',
          'customerId',
          'customer',
          'invoiceId',
          'invoice',
          'canceledAt',
          'needsCustomerFix',
          'paymentAllocationMode',
        ].some((key) => key in v),
      )
    )
      return false;
    if (
      name === 'receipt' &&
      method.startsWith('update') &&
      !values.some((v) =>
        ['usd', 'customerId', 'customer', 'orderId', 'order', 'status', 'needsCustomerFix'].some(
          (key) => key in v,
        ),
      )
    )
      return false;
    if (!method.startsWith('create')) {
      const select = Object.fromEntries(columns[name].map((k) => [k, true]));
      const delegate = tx[name] as unknown as { findMany: (q: Row) => Promise<Row[]> };
      for (const prior of await delegate.findMany({ where: args.where, select })) this.remember(name, prior);
    }
    for (const row of values) this.remember(name, row);
    return true;
  }
  after(name: Model, result: Row) {
    this.remember(name, result);
  }

  async finish(tx: Tx) {
    if (this.batches.size)
      for (const row of await tx.mucontInvoiceGroup.findMany({
        where: { invoiceBatchId: { in: [...this.batches] } },
        select: { orderId: true },
      }))
        this.orders.add(row.orderId);
    if (this.details.size)
      for (const row of await tx.detailItem.findMany({
        where: { detailId: { in: [...this.details] } },
        select: { receiptId: true },
      }))
        put(this.receipts, row.receiptId);
    if (this.receipts.size)
      for (const row of await tx.receipt.findMany({
        where: { id: { in: [...this.receipts] } },
        select: { orderId: true, funding: { select: { id: true } } },
      })) {
        put(this.orders, row.orderId);
        put(this.funding, row.funding?.id);
      }
    if (this.movedOwners.size) {
      const { tree } = await readPolicy(tx);
      const owners = [...tree.ancestors]
        .filter(([id, path]) => this.movedOwners.has(id) || path.some((p) => this.movedOwners.has(p)))
        .map(([id]) => id);
      for (const row of await tx.customer.findMany({
        where: { ownerId: { in: owners } },
        select: { id: true },
      }))
        this.customers.add(row.id);
    }
    if (this.customers.size) {
      const customerId = { in: [...this.customers] };
      for (const o of await tx.order.findMany({
        where: { OR: [{ customerId }, { relocations: { some: { customerId, revokedAt: null } } }] },
        select: { id: true },
      }))
        this.orders.add(o.id);
    }
    if (this.customers.size || this.funding.size)
      for (const c of await tx.prepaymentCredit.findMany({
        where: {
          OR: [{ customerId: { in: [...this.customers] } }, { fundingId: { in: [...this.funding] } }],
        },
        select: { id: true },
      }))
        this.credits.add(c.id);
    if (!this.orders.size && !this.credits.size) return;
    const changes = await planAdjustments(tx, this, 'PAYMENT');
    await applyAdjustments(tx, changes);
    if (changes.add.length || changes.reverse.length) {
      const pending = await tx.emailNotification.findMany({
        where: {
          status: { in: ['PENDING', 'MISSING_RECIPIENT'] },
          receipt: { orderId: { in: [...this.orders] } },
        },
        select: { sourceActorId: true, receiptId: true },
      });
      if (pending.length) {
        const { refreshReceiptNotificationInTransaction } = await import(
          '../email/email-notification-projector'
        );
        for (const row of pending)
          if (row.sourceActorId && row.receiptId)
            await refreshReceiptNotificationInTransaction(tx, {
              receiptId: row.receiptId,
              actorId: row.sourceActorId,
            });
      }
    }
  }
}
