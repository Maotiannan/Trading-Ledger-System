const statusLabels: Record<string, [string, string]> = {
  SIGNING_PENDING: ['待签名', 'Pending signature'],
  SR_Received: ['已登记收款', 'Receipt recorded'],
  Waiting_SWIFT: ['待水单', 'Waiting for SWIFT'],
  Bank_Transfer: ['银行转账中', 'Bank transfer'],
  RECEIVED: ['已签收', 'Received'],
  TRANSFERRED: ['已全额转移', 'Fully transferred'],
  VOIDED: ['已作废', 'Voided'],
  ERROR: ['异常', 'Error'],
  PARTIALLY_TRANSFERRED: ['部分已转移', 'Partially transferred'],
  APPLIED: ['已抵扣', 'Applied'],
};

export function ledgerStatusLabel(status: string, tx: (zh: string, en: string) => string) {
  const label = statusLabels[status];
  return label ? tx(...label) : status || '-';
}
