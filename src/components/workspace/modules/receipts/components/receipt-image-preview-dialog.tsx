'use client';

import { useState } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { formatOrderNameDisplay } from '@/lib/display-format';

export type ReceiptImagePreviewInfo = {
  url: string;
  originalUrl?: string;
  alt: string;
  orderNo: string;
  invNo: string;
  creator: string;
};

export type ReceiptImagePreviewDialogProps = {
  image: ReceiptImagePreviewInfo | null;
  onOpenChange: (open: boolean) => void;
  tx?: (zh: string, en: string) => string;
};

function ImagePreview({ image, text }: {
  image: ReceiptImagePreviewInfo;
  text: NonNullable<ReceiptImagePreviewDialogProps['tx']>;
}) {
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  return (
    <div className="relative grid h-[min(62dvh,40rem)] place-items-center overflow-hidden rounded-lg border bg-muted/30">
      {state === 'loading' && (
        <p role="status" className="text-sm text-muted-foreground">{text('正在加载预览图…', 'Loading preview…')}</p>
      )}
      {state === 'failed' ? (
        <p role="alert" className="px-4 text-center text-sm text-muted-foreground">
          {text('无法加载预览。请点击「查看原图」，或关闭后重试。', 'Could not load the preview. Open the original or close and try again.')}
        </p>
      ) : (
        <img src={image.url} alt={image.alt} decoding="async" onLoad={() => setState('ready')} onError={() => setState('failed')}
          className="absolute inset-0 h-full w-full object-contain" />
      )}
    </div>
  );
}

export function ReceiptImagePreviewDialog({ image, onOpenChange, tx }: ReceiptImagePreviewDialogProps) {
  const text = tx || ((zh: string) => zh);
  return (
    <Dialog open={!!image} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[94dvh] w-[calc(100vw-1rem)] max-w-4xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{text('收据图片', 'Receipt image')}</DialogTitle>
          <DialogDescription className="sr-only">
            {text('收据图片绑定信息', 'Receipt image binding information')}
          </DialogDescription>
        </DialogHeader>
        {image && (
          <div className="grid gap-1 rounded-md border bg-muted/40 p-3 text-sm">
            <div className="break-words">{`${text('已绑定ORDER NO：', 'Bound ORDER NO: ')}${formatOrderNameDisplay(image.orderNo)}`}</div>
            <div className="break-words">{`${text('已绑定发票号：', 'Bound invoice: ')}${image.invNo}`}</div>
            <div className="break-words">{`${text('创建者：', 'Creator: ')}${image.creator}`}</div>
            <a href={image.originalUrl || image.url} target="_blank" rel="noopener noreferrer"
              className="w-fit rounded-sm font-medium text-primary underline underline-offset-2">
              {text('查看原图', 'View original')}
            </a>
          </div>
        )}
        {image && <ImagePreview key={image.url} image={image} text={text} />}
      </DialogContent>
    </Dialog>
  );
}
