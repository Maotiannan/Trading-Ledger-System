import { defaultLocale, type SupportedLocale } from '@/lib/i18n';

type LocalizedMessage = Record<SupportedLocale, string>;

type BusinessMessageRule = {
  match: RegExp;
  message: LocalizedMessage;
};

const exactMessages: Record<string, LocalizedMessage> = {
  '旧 SWIFT 容差已停用，请刷新后使用每张手续费上限': {
    zh: '旧 SWIFT 容差已停用，请刷新后使用每张手续费上限', en: 'The old SWIFT tolerances were retired. Refresh and use the per-copy fee limit.',
  },
  '请在收货人管理中修改收货人或默认项': {
    zh: '请在收货人管理中修改收货人或默认项', en: 'Use CONSIGNEE Management to change consignees or the default.',
  },
  'Customer details on a source invoice are read-only. Use Customer Management.': {
    zh: '来源账单的客户资料为只读，请在客户管理中维护。', en: 'Customer details on a source invoice are read-only. Use Customer Management.',
  },
  'Invalid invoice number. System pool names cannot be used.': {
    zh: 'INV NO 不能为空、超过191个字符或包含控制字符，也不能使用系统资金池名称。',
    en: 'Invalid invoice number. Use 1-191 characters without control characters or system pool names.',
  },
  'Invoice ID and current invoice number are required.': {
    zh: '缺少发票 ID 或原 INV NO，请刷新后重试。', en: 'Invoice ID and current invoice number are required. Refresh and retry.',
  },
  'Invoice number is already occupied.': {
    zh: '此 INV NO 已被其他发票使用。', en: 'Invoice number is already occupied.',
  },
  'Invalid invoice alias.': {
    zh: '别称不能超过 100 个字符或包含控制字符。', en: 'Use up to 100 characters without control characters for the alias.',
  },
  'Invoice number or alias has changed. Refresh before editing.': {
    zh: '发票号或别称已被修改，请刷新后重新编辑。', en: 'Invoice number or alias has changed. Refresh before editing.',
  },
  'Invoice number has changed. Refresh before editing.': {
    zh: 'INV NO 已被修改，请刷新后重新编辑。', en: 'Invoice number has changed. Refresh before editing.',
  },
  'Complete or cancel the pending invoice generation before editing locally.': {
    zh: '请先完成或取消正在进行的发票生成，再修改 INV NO。', en: 'Complete or cancel the pending invoice generation before editing locally.',
  },
  '请选择付款代理': {
    zh: '请选择付款代理',
    en: 'Please select a payment agent.',
  },
  '公司名称不能为空': {
    zh: '公司名称不能为空',
    en: 'Company name is required.',
  },
  '无权限维护付款代理': {
    zh: '无权限维护付款代理',
    en: 'You do not have permission to manage payment agents.',
  },
  '付款代理不存在': {
    zh: '付款代理不存在',
    en: 'Payment agent not found.',
  },
  '无权修改该付款代理': {
    zh: '无权修改该付款代理',
    en: 'You do not have permission to edit this payment agent.',
  },
  '无权使用该付款代理': {
    zh: '无权使用该付款代理',
    en: 'You do not have permission to use this payment agent.',
  },
  '付款代理已创建': {
    zh: '付款代理已创建',
    en: 'Payment agent created.',
  },
  '付款代理已更新': {
    zh: '付款代理已更新',
    en: 'Payment agent updated.',
  },
  '付款代理已删除': {
    zh: '付款代理已删除',
    en: 'Payment agent deleted.',
  },
  '付款代理附件已上传': {
    zh: '付款代理附件已上传',
    en: 'Payment agent file uploaded.',
  },
  '付款代理附件不存在': {
    zh: '付款代理附件不存在',
    en: 'Payment agent file not found.',
  },
  '请选择付款代理后再确认创建': {
    zh: '请选择付款代理后再确认创建',
    en: 'Select a payment agent before confirming creation.',
  },
  '上传付款代理文件失败': {
    zh: '上传付款代理文件失败',
    en: 'Failed to upload payment agent file.',
  },
  '保存付款代理失败': {
    zh: '保存付款代理失败',
    en: 'Failed to save payment agent.',
  },
  '删除付款代理失败': {
    zh: '删除付款代理失败',
    en: 'Failed to delete payment agent.',
  },
};

const paymentMessages = new Map<string, LocalizedMessage>();
for (const [zh, en] of [
  ['收据号已存在，请换一个编号', 'This receipt number already exists. Choose another number.'],
  ['只有管理员可以转移余额', 'Only administrators can transfer balances.'],
  ['订单不存在或不在当前管理范围', 'The order does not exist or is outside your managed scope.'],
  ['该订单使用预付款分配，请使用定金池的预付款转移入口', 'This order uses allocated prepayments. Use the prepayment transfer action in the deposit pool.'],
  ['目标单号不唯一，请核对完整订单号', 'The target order number is not unique. Check the full order number.'],
  ['目标订单客户未正确绑定或不可见，请先修复客户信息', 'The target order has no valid visible customer. Fix its customer information first.'],
  ['目标单号无法唯一匹配客户，请核对订单号或先维护客户', 'The target order does not match exactly one customer. Check the order number or update the customer first.'],
  ['该订单的历史转出无法归属到单张原收据，请先核对历史记录', 'Earlier transfers on this order cannot be traced to one original receipt. Review the history first.'],
  ['请选择原订单、目标订单并输入正确金额', 'Select the source and target orders and enter a valid amount.'],
  ['请选择实际签收人员', 'Select the person who will sign for the receipt.'],
  ['不能转移到同一订单', 'You cannot transfer a balance to the same order.'],
  ['原收据不可用，或需要手动选择原收据', 'The original receipt is unavailable or must be selected manually.'],
  ['转移金额超过当前可用额度，请刷新后重试', 'The transfer exceeds the available amount. Refresh and try again.'],
  ['余额转移已暂停、来源已变化或额度不足，不能定稿', 'Cannot finalize: the transfer is on hold, its source changed, or the available amount is insufficient.'],
  ['这张已签收据只能通过撤销转移处理', 'Use the reverse transfer action for this signed receipt.'],
  ['原转移已撤销或不再可恢复', 'The original transfer was reversed or can no longer be restored.'],
  ['原收据的可转额度或付款明细已变化，无法恢复', 'Cannot restore: the original receipt’s transferable amount or payment details have changed.'],
  ['没有可撤销的签名余额转移', 'There is no signed balance transfer to reverse.'],
  ['该收据已被下游使用或尚未完成签名，不能撤销转移', 'The receipt has already been used or still needs signatures, so the transfer cannot be reversed.'],
  ['收据有关联的余额转移，请先处理该笔转移，不能直接编辑或删除', 'This receipt is linked to a balance transfer. Resolve the transfer before editing or deleting the receipt.'],
  ['付款明细保留原始汇款记录，相关余额转移处理前不能改写或删除', 'This payment detail preserves the original remittance. Resolve the linked transfer before editing or deleting it.'],
  ['余额转移相关收据不能重新归属、改金额或删除，请先处理原转移', 'Resolve the original balance transfer before reassigning, changing the amount of, or deleting its receipts.'],
  ['已作废的转移收据不能签收', 'A voided transfer receipt cannot be marked as received.'],
  ['原付款明细关联已变化，不能签收', 'Cannot mark as received because the original payment detail link changed.'],
  ['缺少有效的操作标识，请重新打开窗口后重试', 'The request ID is missing or invalid. Reopen the dialog and try again.'],
  ['操作内容已变化，请重新打开窗口', 'The request contents changed. Reopen the dialog.'],
  ['订单已变化，请刷新后重试', 'The order changed. Refresh and try again.'],
  ['收据关联已变化，请刷新后重试', 'The receipt link changed. Refresh and try again.'],
  ['预付款分配请求无效。', 'Invalid payment allocation payload.'],
  ['需要管理员权限。', 'Administrator permission is required.'],
  ['客户不在当前管理范围内。', 'Customer is outside your managed scope.'],
  ['未找到预付款额度。', 'Credit was not found.'],
  ['未找到预付款转移记录。', 'Transfer was not found.'],
  ['转移金额必须大于零。', 'Transfer amount must be positive.'],
  ['同一个转移请求编号使用了不同内容，请重新发起。', 'Transfer request ID was reused with different content.'],
  ['可用额度已变化，请刷新后重新转移。', 'Credit balance changed. Refresh before transferring.'],
  ['收据无效或正在审批删除，暂不能使用。', 'This receipt cannot be used while invalid or pending deletion.'],
  ['只能转移未使用且未冻结的预付款。', 'Only unused and unreserved credit may be transferred.'],
  ['目标订单的客户不匹配。', 'Target ORDER customer does not match.'],
  ['目标业务订单不可用。', 'Target business ORDER is unavailable.'],
  ['目标原订单不可用。', 'Target original ORDER is unavailable.'],
  ['原订单来源不可用，或属于其他客户。', 'Original ORDER source is unavailable or belongs to another customer.'],
  ['原订单与客户不匹配。', 'Original ORDER customer does not match.'],
  ['正式账务订单与客户不匹配。', 'Original financial ORDER customer does not match.'],
  ['正式账务订单的绑定与原单号不一致。', 'Financial ORDER binding and original name disagree.'],
  ['订单跟踪记录的绑定与原单号不一致。', 'Tracker binding and original ORDER name disagree.'],
  ['所选来源绑定与单号指向了不同记录。', 'The explicit source binding and ORDER name resolve to different records.'],
  ['原来源属于其他客户。', 'Original source belongs to another customer.'],
  ['订单跟踪记录的客户不匹配。', 'ORDER tracker customer does not match.'],
  ['订单跟踪记录与账务订单的绑定不一致。', 'Tracker and financial ORDER bindings disagree.'],
  ['原单号不唯一，或属于其他客户。', 'Original ORDER is ambiguous or belongs to another customer.'],
  ['原单号现在匹配到多条账务记录。', 'Original ORDER now resolves to multiple financial rows.'],
  ['原账务订单绑定的客户已变化。', 'The stable source ORDER customer has changed.'],
  ['原跟踪订单绑定的客户已变化。', 'The stable source tracker customer has changed.'],
  ['转出和转入指向同一笔额度归属。', 'Source and destination are the same credit owner.'],
  ['目标账单组已取消，请选择有效订单。', 'Target invoice group was canceled. Select an active order.'],
  ['目标订单有待完成的发票生成计划，请先完成或取消后再转移。', 'Target has a pending generated plan. Complete or cancel it before transferring.'],
  ['转入额度已使用、冻结或再次转出。请先处理这些款项，再撤销转移。', 'Transferred credit has been used, reserved or transferred onward. Reconcile that use before reversing.'],
  ['此客户有预付款历史。请保留客户身份，处理额度后再删除。', 'This customer has prepayment funding history. Preserve the customer identity and reconcile the credit before removal.'],
  ['此订单使用预付款分配。请通过发票预付款计划修改应收，不要使用旧版合并、删除或余额转移。', 'This order uses allocated payments. Change its receivable through the invoice funding plan; do not use legacy merge, delete or balance transfer.'],
  ['此收据有已抵扣、冻结或已转移的款项。请先处理这些款项，再修改或删除收据。', 'This receipt has allocated, reserved or transferred funds. Reconcile those uses before changing or deleting the receipt.'],
  ['预付款收据必须保留原始归属。请转移未用额度，不要更改原收据的归属。', 'Allocated-mode receipts keep their original identity. Transfer unused credit explicitly instead of rebinding the original receipt.'],
  ['收据金额无效。', 'Invalid receipt amount.'],
  ['此账单组已取消，请选择有效订单后再收款或定稿。', 'This invoice group was canceled. Select an active order before receiving or finalizing a payment.'],
  ['发票生成正在使用已冻结的付款计划。请先完成或取消该流程，再修改收据。', 'An invoice generation is using a frozen payment plan. Complete or cancel that generation before changing its receipts.'],
  ['收据客户必须与预付款订单的客户一致。', 'Receipt customer must agree with the allocated order.'],
  ['待恢复收据的预付款与原未用来源不再一致。', 'Restored receipt funding no longer matches its original unspent source.'],
] as const) {
  const localized = { zh, en };
  paymentMessages.set(zh, localized);
  paymentMessages.set(en, localized);
}

const ruleMessages: BusinessMessageRule[] = [
  {
    match: /^金额差异 .* 超过允许范围\(±\d+(?:\.\d+)?\)，无法通过验证$/,
    message: {
      zh: '与payment details金额差异过大，录入失败',
      en: 'Amount differs too much from the selected payment detail. Record creation failed.',
    },
  },
  {
    match: /^金额差异 .* 超出正常容差\(±\d+(?:\.\d+)?\)，已标红但允许通过$/,
    message: {
      zh: '与payment details金额存在差异，请确认后继续',
      en: 'Amount differs from the selected payment detail. Please review before continuing.',
    },
  },
  {
    match: /^Invalid input: expected number, received NaN$/i,
    message: {
      zh: '录入内容无效，请检查金额和必填字段',
      en: 'Invalid input. Please check numeric and required fields.',
    },
  },
  {
    match: /^AI识别失败：/i,
    message: {
      zh: 'AI识别失败，请重试',
      en: 'AI recognition failed. Please retry.',
    },
  },
];

export function presentPaymentErrorMessage(raw: string, locale: SupportedLocale): string {
  return paymentMessages.get(raw.trim())?.[locale] ?? raw;
}

export function presentBusinessErrorMessage(raw: string, locale: SupportedLocale = defaultLocale): string {
  const message = String(raw || '').trim();
  if (!message) return message;
  const paymentMessage = presentPaymentErrorMessage(message, locale);
  if (paymentMessage !== message) return paymentMessage;
  if (exactMessages[message]) return exactMessages[message][locale];
  for (const rule of ruleMessages) {
    if (rule.match.test(message)) {
      return rule.message[locale];
    }
  }
  return message;
}
