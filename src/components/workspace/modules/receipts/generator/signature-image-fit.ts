type Box = { x: number; y: number; w: number; h: number };

export function fitSignatureImage(source: HTMLImageElement | HTMLCanvasElement, box: Box, align: 'center' | 'bottom') {
  const sourceWidth = ('naturalWidth' in source ? source.naturalWidth : 0) || source.width;
  const sourceHeight = ('naturalHeight' in source ? source.naturalHeight : 0) || source.height;
  const scale = Math.min(box.w / sourceWidth, box.h / sourceHeight);
  const w = sourceWidth * scale;
  const h = sourceHeight * scale;
  return { x: box.x + (box.w - w) / 2, y: box.y + (box.h - h) * (align === 'bottom' ? 1 : 0.5), w, h };
}
