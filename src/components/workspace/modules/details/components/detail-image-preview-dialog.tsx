'use client';

import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useUiText } from '@/components/workspace/hooks/use-ui-text';

export type DetailImagePreviewDialogProps = {
  image: { url: string; name: string } | null;
  onOpenChange: (open: boolean) => void;
};

export function DetailImagePreviewDialog({ image, onOpenChange }: DetailImagePreviewDialogProps) {
  const tx = useUiText();
  return (
    <Dialog open={!!image} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[94dvh] w-[calc(100%-1rem)] max-w-[calc(100%-1rem)] sm:w-[calc(100%-2rem)] sm:max-w-4xl">
        <DialogHeader>
          <DialogTitle className="break-all">{image?.name}</DialogTitle>
          <DialogDescription className="sr-only">{tx('查看付款明细附件', 'Preview Payment Detail attachment')}</DialogDescription>
        </DialogHeader>
        <div className="flex min-w-0 justify-center">
          {image && <img src={image.url} alt={image.name} decoding="async" className="h-auto max-h-[min(76dvh,48rem)] w-auto max-w-full rounded-lg object-contain" />}
        </div>
      </DialogContent>
    </Dialog>
  );
}
