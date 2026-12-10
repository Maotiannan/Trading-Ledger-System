'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { apiCall, apiUploadCall, getApiErrorMessage, useLatestRequestGuard } from '@/components/workspace/shared';
import { useRequestText } from '@/components/workspace/hooks/use-request-text';
import type { CustomerCompanyFileSummary } from '../types';

type FileOperation = 'loading' | 'uploading' | 'saving' | 'deleting' | null;

export function CustomerCompanyFiles({ customerId, tx }: {
  customerId: string;
  tx: (zh: string, en: string) => string;
}) {
  const [files, setFiles] = useState<CustomerCompanyFileSummary[]>([]);
  const [operation, setOperation] = useState<FileOperation>('loading');
  const [percent, setPercent] = useState<number | null>(null);
  const [error, setError] = useState('');
  const busy = useRef(true);
  const guard = useLatestRequestGuard();
  const requestText = useRequestText(tx);

  useEffect(() => {
    const token = guard.nextToken();
    void (async () => {
      try {
        const result = await apiCall(`customer?action=company-files&customerId=${encodeURIComponent(customerId)}`);
        if (!result.success || !Array.isArray(result.data)) throw result;
        if (guard.isLatest(token)) setFiles(result.data);
      } catch (error) {
        if (guard.isLatest(token)) {
          setError(getApiErrorMessage(error, requestText('加载公司文件失败', 'Failed to load company files.')));
        }
      } finally {
        if (guard.isLatest(token)) {
          busy.current = false;
          setOperation(null);
        }
      }
    })();
    // An open dialog owns its operations, including when the same customer is reopened.
    return () => { guard.nextToken(); };
  }, [customerId, guard, requestText]);

  async function changeFiles(change: { file: File } | { assetId: string }) {
    if (busy.current) return;
    busy.current = true;
    const token = guard.nextToken();
    const uploading = 'file' in change;
    setError('');
    setPercent(null);
    setOperation(uploading ? 'uploading' : 'deleting');
    try {
      if (uploading) {
        const formData = new FormData();
        formData.append('action', 'upload-company-file');
        formData.append('customerId', customerId);
        formData.append('file', change.file);
        const result = await apiUploadCall('customer', formData, {
          onUploadStageChange: (stage) => { if (guard.isLatest(token)) setOperation(stage); },
          onUploadProgress: ({ percent }) => { if (guard.isLatest(token)) setPercent(percent); },
        });
        if (!result.success || !result.data?.file?.id) throw result;
        const saved: CustomerCompanyFileSummary = result.data.file;
        if (guard.isLatest(token)) setFiles((previous) => [saved, ...previous.filter((file) => file.id !== saved.id)]);
      } else {
        const result = await apiCall('customer', {
          method: 'POST',
          body: JSON.stringify({ action: 'delete-company-file', assetId: change.assetId }),
        });
        if (!result.success) throw result;
        if (guard.isLatest(token)) setFiles((previous) => previous.filter((file) => file.id !== change.assetId));
      }
    } catch (error) {
      if (guard.isLatest(token)) {
        setError(getApiErrorMessage(error, uploading
          ? requestText('上传公司文件失败', 'Failed to upload company file.')
          : requestText('删除公司文件失败', 'Failed to delete company file.')));
      }
    } finally {
      if (guard.isLatest(token)) {
        guard.nextToken();
        busy.current = false;
        setOperation(null);
      }
    }
  }

  const status = operation === 'loading' ? tx('正在加载文件…', 'Loading files…')
    : operation === 'uploading' ? tx(`上传中${percent === null ? '…' : ` ${percent}%`}`, `Uploading${percent === null ? '…' : ` ${percent}%`}`)
    : operation === 'saving' ? tx('保存中…', 'Saving…')
    : operation === 'deleting' ? tx('删除中…', 'Deleting…')
    : '';

  return (
    <section aria-label={tx('公司文件', 'Company Files')} className="space-y-3 rounded-md border p-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-sm font-medium">{tx('公司文件', 'Company Files')}</p>
          <p className="text-xs text-muted-foreground">
            {tx('新文件会追加保存，不会覆盖旧文件或自动填写资料。', 'New files are appended without replacing existing files or filling in details.')}
          </p>
        </div>
        <div className="min-w-0 max-w-full">
          <Label htmlFor="customer-company-file-upload" className="sr-only">{tx('上传公司文件', 'Upload company file')}</Label>
          <Input
            id="customer-company-file-upload"
            type="file"
            accept="image/*,.pdf,.txt,.doc,.docx,.xls,.xlsx"
            disabled={operation !== null}
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              if (file) void changeFiles({ file });
              event.currentTarget.value = '';
            }}
          />
        </div>
      </div>
      <p role="status" className={status ? 'text-sm text-muted-foreground' : 'sr-only'}>{status}</p>
      {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
      <div className="space-y-2">
        {!files.length && operation !== 'loading' && !error && (
          <p className="text-sm text-muted-foreground">{tx('当前没有公司文件', 'No company files yet.')}</p>
        )}
        {files.map((file) => (
          <div key={file.id} className="flex min-w-0 items-center justify-between gap-2 rounded-md bg-muted/50 px-3 py-2 text-sm">
            <div className="min-w-0">
              <p className="truncate font-medium" title={file.name}>{file.name}</p>
              <p className="text-xs text-muted-foreground">{Math.max(1, Math.round(file.sizeBytes / 1024))} KB</p>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={tx('删除文件', 'Delete file')}
              onClick={() => void changeFiles({ assetId: file.id })}
              disabled={operation !== null}
            >
              {tx('删除', 'Delete')}
            </Button>
          </div>
        ))}
      </div>
    </section>
  );
}
