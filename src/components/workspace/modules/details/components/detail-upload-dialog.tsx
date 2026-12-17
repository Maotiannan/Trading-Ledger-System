'use client';

import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Progress } from '@/components/ui/progress';
import { MoneyInput } from '@/components/workspace/modules/shared/money-input';
import { Check, Loader2 } from 'lucide-react';
import type { DetailOcrResult, DetailOcrUploadStatus, PaymentAgentSummary } from '../types';

export type DetailUploadDialogProps = {
  open: boolean;
  uploading: boolean;
  submitting: boolean;
  error: string | null;
  imagePreview: string | null;
  ocrResult: DetailOcrResult | null;
  ocrUploadStatus: DetailOcrUploadStatus;
  ocrUploadMessage: string | null;
  ocrUploadProgress: number | null;
  agents: PaymentAgentSummary[];
  agentsLoading: boolean;
  selectedAgentId: string;
  tx: (zh: string, en: string) => string;
  onOpenChange: (open: boolean) => void;
  onSelectedAgentIdChange: (value: string) => void;
  onFileSelect: (event: React.ChangeEvent<HTMLInputElement>) => void;
  onOcrResultChange: (value: DetailOcrResult | null) => void;
  onConfirm: () => void;
};

export function DetailUploadDialog({
  open,
  uploading,
  submitting,
  error,
  imagePreview,
  ocrResult,
  ocrUploadStatus,
  ocrUploadMessage,
  ocrUploadProgress,
  agents,
  agentsLoading,
  selectedAgentId,
  tx,
  onOpenChange,
  onSelectedAgentIdChange,
  onFileSelect,
  onOcrResultChange,
  onConfirm,
}: DetailUploadDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[calc(100vw-1rem)] max-w-[calc(100vw-1rem)] overflow-hidden p-0 max-h-[90dvh] sm:max-w-2xl">
        <div className="flex max-h-[90dvh] min-w-0 flex-col">
          <DialogHeader className="shrink-0 border-b px-4 py-4 sm:px-6">
            <DialogTitle>{tx('上传付款明细', 'Upload Payment Detail')}</DialogTitle>
            <DialogDescription>{tx('上传付款明细图片，AI将自动识别内容', 'Upload payment detail image and let AI recognize content')}</DialogDescription>
          </DialogHeader>
          <div className="min-h-0 min-w-0 flex-1 overflow-y-auto px-4 py-4 sm:px-6">
            <div className="space-y-4">
              {error && (
                <Alert variant="destructive">
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              )}
              <div className="border-2 border-dashed rounded-lg p-4">
                <Input type="file" accept="image/*" onChange={onFileSelect} />
              </div>

              {ocrUploadStatus !== 'idle' && ocrUploadMessage && (
                <div className="rounded-lg border px-4 py-3 space-y-3">
                  <div className="flex items-center gap-2 text-sm">
                    {(ocrUploadStatus === 'compressing' || ocrUploadStatus === 'uploading' || ocrUploadStatus === 'saving') && (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    )}
                    <span>{ocrUploadMessage}</span>
                  </div>
                  {(ocrUploadStatus === 'uploading' || ocrUploadStatus === 'saving') && (
                    <Progress value={ocrUploadStatus === 'saving' ? 100 : (ocrUploadProgress ?? 0)} />
                  )}
                </div>
              )}

              {imagePreview && (
                <div className="border rounded-lg p-2">
                  <img src={imagePreview} alt="Preview" className="max-h-48 mx-auto rounded" />
                </div>
              )}

              {ocrResult && (
                <div className="space-y-3 border rounded-lg p-4">
                  <h4 className="font-medium">{tx('识别结果', 'Recognition Result')}</h4>
                  <div>
                    <Label className="text-sm text-gray-500">{tx('付款代理', 'Payment Agent')}</Label>
                    <select
                      className="mt-1 w-full rounded-md border px-3 py-2 text-sm"
                      value={selectedAgentId}
                      onChange={(event) => onSelectedAgentIdChange(event.target.value)}
                    >
                      <option value="">
                        {agentsLoading ? tx('加载中...', 'Loading...') : tx('请选择付款代理', 'Please select a payment agent')}
                      </option>
                      {agents.map((agent) => (
                        <option key={agent.id} value={agent.id}>
                          {agent.companyName}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <Label className="text-sm text-gray-500">{tx('日期', 'Date')}</Label>
                    <Input value={ocrResult.date || ''} onChange={(e) => onOcrResultChange({ ...ocrResult, date: e.target.value })} />
                  </div>
                  <div className="space-y-2">
                    <Label className="text-sm text-gray-500">{tx('明细项目', 'Detail Items')}</Label>
                    {ocrResult.items.map((item, index) => (
                    <div key={index} className="grid min-w-0 grid-cols-1 gap-2 md:grid-cols-3">
                        <Input
                          placeholder={tx('唛头', 'Mark')}
                          value={item.mark || ''}
                          onChange={(e) => {
                            const newItems = [...ocrResult.items];
                            newItems[index] = { ...item, matchedReceiptId: null, mark: e.target.value };
                            onOcrResultChange({ ...ocrResult, items: newItems });
                          }}
                        />
                        <Input
                          placeholder={tx('单号', 'Order No.')}
                          value={item.orderNo || ''}
                          onChange={(e) => {
                            const newItems = [...ocrResult.items];
                            newItems[index] = { ...item, matchedReceiptId: null, orderNo: e.target.value };
                            onOcrResultChange({ ...ocrResult, items: newItems });
                          }}
                        />
                        <MoneyInput
                          placeholder={tx('金额', 'Amount')}
                          value={item.amount || ''}
                          onValueChange={(value) => {
                            const trimmed = value.trim();
                            const newItems = [...ocrResult.items];
                            newItems[index] = { ...item, matchedReceiptId: null, amount: trimmed ? Number(trimmed) : 0 };
                            onOcrResultChange({ ...ocrResult, items: newItems });
                          }}
                        />
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
          <DialogFooter className="shrink-0 border-t px-4 py-4 flex-col-reverse gap-2 sm:flex-row sm:gap-0 sm:px-6">
            <Button variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>{tx('取消', 'Cancel')}</Button>
            <Button onClick={onConfirm} disabled={!ocrResult || !selectedAgentId || submitting || uploading || agentsLoading}>
              {submitting ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin mr-2" />
                  {tx('处理中...', 'Processing...')}
                </>
              ) : (
                <>
                  <Check className="h-4 w-4 mr-2" /> {tx('确认创建', 'Confirm Create')}
                </>
              )}
            </Button>
          </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
  );
}
