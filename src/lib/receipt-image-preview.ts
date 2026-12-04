import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { NextResponse } from 'next/server';
import sharp from 'sharp';
import { createApiError } from '@/lib/api-error';
import { logger } from '@/lib/logger';
import { privateFileResponse } from '@/lib/private-file-response';

function boundedInt(raw: string | undefined, fallback: number, min: number, max: number) {
  const value = Number(raw);
  return raw && Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

const dimensions = {
  width: boundedInt(process.env.RECEIPT_PREVIEW_MAX_WIDTH, 960, 320, 1600),
  height: boundedInt(process.env.RECEIPT_PREVIEW_MAX_HEIGHT, 1280, 480, 2000),
};
const quality = boundedInt(process.env.RECEIPT_PREVIEW_JPEG_QUALITY, 82, 50, 95);
const memoryBytes = boundedInt(process.env.RECEIPT_PREVIEW_MEMORY_CACHE_MB, 32, 1, 64) * 1024 ** 2;
const maxSourceBytes = 16 * 1024 ** 2;
const maxInputPixels = 16_000_000;
const maxConcurrentEncodes = 2;
const maxCacheEntries = 256;
const previewSpecVersion = 1;
const rasterFormats = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const sourceMimes: Record<string, string> = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp',
  '.heic': 'image/heic', '.heif': 'image/heif', '.pdf': 'application/pdf',
};

type PreviewResult = { kind: 'image'; bytes: Buffer } | { kind: 'busy' | 'unsupported' };

export function createReceiptPreviewCache(
  maxBytes: number, concurrency: number, encode: (source: string) => Promise<Buffer>,
) {
  const entries = new Map<string, Buffer>();
  const pending = new Map<string, Promise<PreviewResult>>();
  let bytes = 0;

  const peek = (key: string) => {
    const hit = entries.get(key);
    if (hit) {
      entries.delete(key);
      entries.set(key, hit);
    }
    return hit;
  };

  function load(key: string, source: string): Promise<PreviewResult> {
    const hit = peek(key);
    if (hit) return Promise.resolve({ kind: 'image', bytes: hit });
    const active = pending.get(key);
    if (active) return active;
    if (pending.size >= concurrency) return Promise.resolve({ kind: 'busy' });

    const operation = Promise.resolve().then(() => encode(source)).then<PreviewResult, PreviewResult>(output => {
      if (output.length <= maxBytes) {
        while (bytes + output.length > maxBytes || entries.size >= maxCacheEntries) {
          const oldest = entries.keys().next().value!;
          bytes -= entries.get(oldest)!.length;
          entries.delete(oldest);
        }
        entries.set(key, output);
        bytes += output.length;
      }
      return { kind: 'image', bytes: output };
    }, () => ({ kind: 'unsupported' })).finally(() => pending.delete(key));
    pending.set(key, operation);
    return operation;
  }

  return { peek, load };
}

export function encodeReceiptPreview(source: string) {
  return sharp(source, { limitInputPixels: maxInputPixels, sequentialRead: true })
    .rotate()
    .resize({ ...dimensions, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#ffffff' })
    .jpeg({ quality, mozjpeg: true, progressive: true })
    .timeout({ seconds: 5 })
    .toBuffer();
}

export function receiptPreviewKey(source: string, stats: Stats) {
  return createHash('sha256').update(JSON.stringify([
    previewSpecVersion, source, stats.size, stats.mtimeMs, stats.ctimeMs, stats.ino,
    dimensions.width, dimensions.height, quality,
  ])).digest('hex');
}

const previews = createReceiptPreviewCache(memoryBytes, maxConcurrentEncodes, async source => {
  try {
    return await encodeReceiptPreview(source);
  } catch (error) {
    logger.warn('Receipt preview could not be encoded; using the original');
    throw error;
  }
});

function missingPreview() {
  return createApiError({ code: 'RESOURCE_NOT_FOUND', status: 404, message: '收据图片不存在' });
}

// Call only after both receipt visibility and transfer-source permission checks.
export async function receiptImagePreviewResponse(request: Request, source: string, sensitive: boolean) {
  const headers = new Headers({
    'Cache-Control': sensitive ? 'private, no-store' : 'private, no-cache',
    Vary: 'Cookie',
    'X-Content-Type-Options': 'nosniff',
  });
  const extension = path.extname(source).toLowerCase();
  async function original() {
    const originalRequest = sensitive ? new Request(request) : request;
    if (sensitive) {
      originalRequest.headers.delete('if-none-match');
      originalRequest.headers.delete('if-modified-since');
    }
    const raw = await privateFileResponse(originalRequest, source, {
      contentType: sourceMimes[extension] || 'application/octet-stream', disposition: 'inline',
    });
    if (sensitive) {
      raw.headers.delete('ETag');
      raw.headers.delete('Last-Modified');
    }
    headers.forEach((value, key) => raw.headers.set(key, value));
    return raw;
  }

  try {
    const info = await stat(source);
    if (!info.isFile()) throw missingPreview();
    if (!rasterFormats.has(extension) || info.size > maxSourceBytes) return await original();

    const key = receiptPreviewKey(source, info);
    const etag = `W/"${key}"`;
    const cached = previews.peek(key);
    const matches = request.headers.get('if-none-match')?.split(',')
      .some(value => value.trim().replace(/^W\//, '') === `"${key}"`);

    if (!sensitive && matches) {
      headers.set('ETag', etag);
      return new NextResponse(null, { status: 304, headers });
    }
    if (request.method === 'HEAD' && !cached) return new NextResponse(null, { headers });
    const result = cached ? { kind: 'image' as const, bytes: cached } : await previews.load(key, source);
    if (result.kind === 'unsupported') return await original();
    if (result.kind !== 'image') {
      headers.set('Cache-Control', 'private, no-store');
      headers.set('Retry-After', '1');
      return new NextResponse(null, { status: 503, headers });
    }

    if (!sensitive) headers.set('ETag', etag);
    headers.set('Content-Type', 'image/jpeg');
    headers.set('Content-Disposition', 'inline; filename="receipt-preview.jpg"');
    headers.set('Content-Length', String(result.bytes.length));
    return new NextResponse(request.method === 'HEAD' ? null : new Uint8Array(result.bytes), { headers });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') throw missingPreview();
    throw error;
  }
}
