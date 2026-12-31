import { addMoney, subtractMoney, type MoneyInput } from '@/lib/money';

export const activeSettlements = {
  where: { reversedAt: null },
  select: { amount: true, customerId: true, kind: true, receiptId: true, subjectId: true },
} as const;

export type Adjustments = {
  settlements?: readonly {
    kind: string;
    amount: MoneyInput;
    customerId: string;
    receiptId?: string | null;
    subjectId?: string;
  }[];
};

// Receipt amounts and the raw Order cache are never net of non-cash adjustments.
export function rounding(row: Adjustments, customerId?: string, subjectId?: string) {
  return addMoney(
    row.settlements
      ?.filter(
        (a) =>
          (a.kind === 'ORDER' || a.kind === 'LEGACY') &&
          (!customerId || a.customerId === customerId) &&
          (!subjectId || a.subjectId === subjectId),
      )
      .map((a) => a.amount) ?? [],
  );
}

export function businessBalance(row: Adjustments, raw: MoneyInput, customerId?: string) {
  return subtractMoney(raw, rounding(row, customerId));
}

export function creditRounding(row: Adjustments) {
  return addMoney(row.settlements?.filter((a) => a.kind === 'CREDIT').map((a) => a.amount) ?? []).negated();
}
