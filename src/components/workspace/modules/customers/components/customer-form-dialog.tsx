'use client';

import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import type { CustomerFormState, CustomerOwnerOption } from '../types';
import { CustomerCompanyFiles } from './customer-company-files';

export type CustomerFormDialogProps = {
  open: boolean;
  editing: Record<string, unknown> | null;
  form: CustomerFormState;
  isAdmin: boolean;
  ownerOptions: CustomerOwnerOption[];
  tx: (zh: string, en: string) => string;
  phoneConflict: boolean;
  phoneConflictMessage: string;
  accountId?: string;
  onOpenChange: (open: boolean) => void;
  onFormChange: (updater: (prev: CustomerFormState) => CustomerFormState) => void;
  onSubmit: () => void;
};

export function CustomerFormDialog({
  open,
  editing,
  form,
  isAdmin,
  ownerOptions,
  tx,
  phoneConflict,
  phoneConflictMessage,
  accountId,
  onOpenChange,
  onFormChange,
  onSubmit,
}: CustomerFormDialogProps) {
  const customerId = open ? String(editing?.id || '') : '';

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{editing ? tx('编辑客户', 'Edit Customer') : tx('创建客户', 'Create Customer')}</DialogTitle>
            <DialogDescription>
              {tx('维护客户基础信息，手机号允许重复但会显示冲突提示。', 'Maintain customer details. Duplicate phone numbers are allowed but highlighted as conflicts.')}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <Input placeholder="MARK*" value={form.mark} onChange={(e) => onFormChange((prev) => ({ ...prev, mark: e.target.value }))} />
            <Input placeholder="ORDER_NAME*" value={form.orderName} onChange={(e) => onFormChange((prev) => ({ ...prev, orderName: e.target.value.toUpperCase() }))} />
            {editing && (
              <div className="space-y-2 rounded-md border p-3">
                <div className="flex items-center justify-between">
                  <p className="text-sm font-medium">{tx('附加 ORDER_NAME', 'Additional ORDER_NAME')}</p>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => onFormChange((prev) => ({ ...prev, orderNames: [...prev.orderNames, ''] }))}
                  >
                    {tx('新增', 'Add')}
                  </Button>
                </div>
                <div className="space-y-2">
                  {form.orderNames.length === 0 ? (
                    <p className="text-sm text-muted-foreground">{tx('当前没有附加 ORDER_NAME', 'No additional ORDER_NAME yet.')}</p>
                  ) : form.orderNames.map((value, index) => (
                    <div key={`alias-${index}`} className="flex items-center gap-2">
                      <Input
                        placeholder={tx('附加 ORDER_NAME', 'Additional ORDER_NAME')}
                        value={value}
                        onChange={(e) => onFormChange((prev) => ({
                          ...prev,
                          orderNames: prev.orderNames.map((item, itemIndex) => (itemIndex === index ? e.target.value.toUpperCase() : item)),
                        }))}
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => onFormChange((prev) => ({
                          ...prev,
                          orderNames: prev.orderNames.filter((_, itemIndex) => itemIndex !== index),
                        }))}
                      >
                        {tx('删除', 'Remove')}
                      </Button>
                    </div>
                  ))}
                </div>
              </div>
            )}
            <Input placeholder="NAME*" value={form.name} onChange={(e) => onFormChange((prev) => ({ ...prev, name: e.target.value }))} />
            <div className="space-y-1">
              <Input
                placeholder="PHONE*"
                value={form.phone}
                title={phoneConflict ? phoneConflictMessage : undefined}
                className={cn(phoneConflict && 'border-red-500 text-red-600 focus-visible:ring-red-200')}
                onChange={(e) => onFormChange((prev) => ({ ...prev, phone: e.target.value }))}
              />
              {phoneConflict && (
                <p className="text-sm text-red-600">{phoneConflictMessage}</p>
              )}
            </div>
            <Input placeholder="CITY*" value={form.city} onChange={(e) => onFormChange((prev) => ({ ...prev, city: e.target.value }))} />
            {editing ? <p className="self-center text-sm text-muted-foreground">
              {tx('收货人及默认项：请在客户列表点击 CONSIGNEE 管理。', 'To manage consignees or change the default, click CONSIGNEE in the customer list.')}
            </p> : <Input placeholder={tx('CONSIGNEE(可空)', 'CONSIGNEE (optional)')} value={form.consignee} onChange={(e) => onFormChange((prev) => ({ ...prev, consignee: e.target.value }))} />}
            {isAdmin && (
              <select
                className="h-10 border rounded-md px-3 text-sm bg-white"
                value={form.ownerId}
                onChange={(e) => onFormChange((prev) => ({ ...prev, ownerId: e.target.value }))}
              >
                {ownerOptions.map((option) => (
                  <option key={option.id} value={option.id}>
                    {`${option.email} (${option.role})`}
                  </option>
                ))}
              </select>
            )}
            {isAdmin && (
              <>
                <Input placeholder="COMPANY_NAME" value={form.companyName} onChange={(e) => onFormChange((prev) => ({ ...prev, companyName: e.target.value }))} />
                <Input placeholder="CREDIT" type="number" min="0" step="0.01" value={form.credit} onChange={(e) => onFormChange((prev) => ({ ...prev, credit: e.target.value }))} />
                <details className="col-span-full rounded-md border p-2">
                  <summary className="cursor-pointer text-sm">{tx('客户 / 信保编码', 'Customer / credit codes')}</summary>
                  <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <Input aria-label="CUSTOMER CODE" placeholder="CUSTOMER CODE" maxLength={191} value={form.customerCode || ''} onChange={(e) => {
                      const customerCode = e.currentTarget.value;
                      onFormChange((prev) => ({ ...prev, customerCode }));
                    }} />
                    <Input aria-label="CREDIT CODE" placeholder="CREDIT CODE" maxLength={191} value={form.creditCode || ''} onChange={(e) => {
                      const creditCode = e.currentTarget.value;
                      onFormChange((prev) => ({ ...prev, creditCode }));
                    }} />
                    <p className="text-xs text-muted-foreground sm:col-span-2">{tx('CREDIT 不为零时两项必填；不显示在客户列表中。', 'Both codes are required when CREDIT is not zero; hidden from the customer list.')}</p>
                  </div>
                </details>
                <Input placeholder="COMPANY_ADDRESS" value={form.companyAddress} onChange={(e) => onFormChange((prev) => ({ ...prev, companyAddress: e.target.value }))} />
                <div className="flex flex-col gap-1">
                  <Label htmlFor="customer-company-contact">{tx('公司联系方式', 'Company contact details')}</Label>
                  <Textarea id="customer-company-contact" placeholder="COMPANY_CONTACT" maxLength={2000} value={form.companyContact || ''} onChange={(e) => {
                    const companyContact = e.currentTarget.value;
                    onFormChange((prev) => ({ ...prev, companyContact }));
                  }} />
                  <p className="text-xs text-muted-foreground">{tx('选填；填写该公司的联系方式，不会自动使用客户PHONE。', 'Optional. Contact details for this company; the customer PHONE is not used automatically.')}</p>
                </div>
              </>
            )}
            {customerId && <CustomerCompanyFiles key={`${accountId}:${customerId}`} customerId={customerId} tx={tx} />}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => onOpenChange(false)}>{tx('取消', 'Cancel')}</Button>
            <Button onClick={onSubmit}>{tx('保存', 'Save')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
