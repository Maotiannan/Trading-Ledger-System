'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Ellipsis, Loader2, Plus, RefreshCw, Upload } from 'lucide-react';

export type InvoiceToolbarProps = {
  isManager: boolean;
  invoiceImporting: boolean;
  rematchLoading: boolean;
  tx: (zh: string, en: string) => string;
  inputRef: React.RefObject<HTMLInputElement | null>;
  onFileChange: (file: File) => void;
  onDownloadTemplate: () => void;
  onOpenImport: () => void;
  onOpenRematch: () => void;
  onOpenCreate: () => void;
};

export function InvoiceToolbar({
  isManager,
  invoiceImporting,
  rematchLoading,
  tx,
  inputRef,
  onFileChange,
  onDownloadTemplate,
  onOpenImport,
  onOpenRematch,
  onOpenCreate,
}: InvoiceToolbarProps) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="flex flex-wrap items-center justify-between gap-1">
      <h2 className="text-lg font-bold sm:text-2xl">
        <span className="@min-[560px]/workspace:hidden">{tx('账单管理', 'Invoices')}</span>
        <span className="hidden @min-[560px]/workspace:inline">{tx('账单管理', 'Invoice Management')}</span>
      </h2>
      <div className="flex flex-wrap items-center gap-1 sm:justify-end">
        {isManager && (
          <>
            <input
              ref={inputRef}
              type="file"
              accept=".xlsx"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) onFileChange(file);
              }}
            />
            <Button variant="outline" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
              aria-label={tx('更多', 'More')} className="size-10 @min-[1000px]/workspace:hidden">
              <Ellipsis className="size-5" />
            </Button>
            <div className={`flex-wrap gap-1 @min-[1000px]/workspace:flex ${expanded ? "flex" : "hidden"}`}>
              <Button variant="outline" onClick={onDownloadTemplate}>
                {tx('下载账单模板', 'Download Invoice Template')}
              </Button>
              <Button variant="outline" disabled={invoiceImporting} onClick={onOpenImport}>
                {invoiceImporting ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Upload className="h-4 w-4 mr-2" />}
                {tx('批量上传账单', 'Bulk Import Invoices')}
              </Button>
              <Button variant="outline" onClick={onOpenRematch} disabled={rematchLoading}>
                {rematchLoading ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <RefreshCw className="h-4 w-4 mr-2" />}
                {tx('刷新匹配', 'Rematch')}
              </Button>
            </div>
            <Button aria-label={tx('直接创建账单', 'Create Invoice')} onClick={onOpenCreate}>
              <Plus className="size-4" />
              <span className="@min-[560px]/workspace:hidden">{tx('创建', 'Create')}</span>
              <span className="hidden @min-[560px]/workspace:inline">{tx('直接创建账单', 'Create Invoice')}</span>
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
