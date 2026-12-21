'use client';

import { useId, useState } from 'react';
import { Loader2, Pencil } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { toast } from '@/hooks/use-toast';
import { apiCall } from '@/components/workspace/api/client';
import { SYSTEM_POOL_INVOICE_NOS } from '@/lib/payment-type-classifier';
import type { Invoice } from '@/lib/store';

export function InvoiceRenameAction({ mobile = false, invoice, isAdmin, tx, onChanged }: {
  mobile?: boolean; invoice: Invoice; isAdmin: boolean; tx: (zh: string, en: string) => string; onChanged?: () => void | Promise<void>;
}) {
  const inputId = useId();
  const [open, setOpen] = useState(false);
  const [invNo, setInvNo] = useState(invoice.invNo);
  const [expectedInvNo, setExpectedInvNo] = useState(invoice.invNo);
  const [busy, setBusy] = useState(false);
  const [alias, setAlias] = useState(invoice.alias ?? '');
  const [expectedAlias, setExpectedAlias] = useState(invoice.alias ?? null);
  if (SYSTEM_POOL_INVOICE_NOS.has(invoice.invNo)) return null;
  const canRename = isAdmin && invoice.canRename !== false;
  const numberChanged = canRename && invNo.trim() !== expectedInvNo;
  const aliasChanged = alias.trim() !== (expectedAlias ?? '');
  const canSave = !busy && !!invNo.trim() && (numberChanged || aliasChanged);
  const title = !canRename ? tx('修改别称', 'Edit alias') : tx('修改整单 INV NO', 'Change invoice number');
  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!canSave) return;
    setBusy(true);
    try {
      const edit = { alias: alias.trim(), expectedAlias };
      if (numberChanged) {
        await apiCall('invoice', { method: 'PUT', body: JSON.stringify({
          action: 'renameInvoice', invoiceId: invoice.id, expectedInvNo, invNo: invNo.trim(),
          ...(aliasChanged ? edit : {}),
        }) });
      } else {
        await apiCall('invoice/alias', { method: 'POST', body: JSON.stringify({
          invoiceId: invoice.id, expectedInvNo, ...edit,
        }) });
      }
      await onChanged?.();
      setOpen(false);
      toast({ title: !numberChanged ? tx('别称已保存', 'Alias saved') : tx('INV NO 已修改，关联收款保持不变', 'Invoice number updated; linked payments are unchanged') });
    } catch (error) {
      toast({ variant: 'destructive', title: error instanceof Error ? error.message : tx('修改失败', 'Update failed') });
    } finally { setBusy(false); }
  };
  return <span className={mobile ? "contents" : "inline-flex shrink-0"} onClick={event => event.stopPropagation()}>
    <Dialog open={open} onOpenChange={next => {
      if (busy) return;
      if (next) {
        setInvNo(invoice.invNo); setExpectedInvNo(invoice.invNo);
        setAlias(invoice.alias ?? ''); setExpectedAlias(invoice.alias ?? null);
      }
      setOpen(next);
    }}>
      <DialogTrigger asChild><Button variant={mobile ? "outline" : "ghost"} size={mobile ? "default" : "icon"} className={mobile ? undefined : "size-8"} title={title} aria-label={title}>
        <Pencil className="size-4" />{mobile && title}
      </Button></DialogTrigger>
      <DialogContent className="w-[calc(100vw-2rem)] max-w-md">
        <form onSubmit={event => void save(event)} className="flex min-w-0 flex-col gap-4">
          <DialogHeader><DialogTitle>{title}</DialogTitle><DialogDescription>
            {canRename && tx('整张发票及关联收款将显示新号，金额和订单不变。已生成的文件保留原样。',
              'The whole invoice and linked payments will use the new number. Amounts and orders stay unchanged. Existing files are preserved.')}
            {' '}{tx('别称仅在账单管理共享显示，留空即可清除。', 'The alias is shared in Invoice Management only. Leave blank to clear it.')}
          </DialogDescription></DialogHeader>
          <div className="flex min-w-0 flex-col gap-2">
            <Label htmlFor={inputId}>INV NO</Label>
            <Input id={inputId} value={invNo} readOnly={!canRename} onChange={event => setInvNo(event.target.value)} maxLength={191} disabled={busy} autoComplete="off" required />
          </div>
          <div className="flex min-w-0 flex-col gap-2">
            <Label htmlFor={inputId + '-alias'}>{tx('别称', 'Alias')}</Label>
            <Input id={inputId + '-alias'} value={alias} onChange={event => setAlias(event.target.value)}
              maxLength={100} disabled={busy} autoComplete="off" />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={() => setOpen(false)}>{tx('取消', 'Cancel')}</Button>
            <Button type="submit" disabled={!canSave}>
              {busy && <Loader2 className="size-4 animate-spin" />}{tx('保存', 'Save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  </span>;
}
