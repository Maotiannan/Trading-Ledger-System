/** @jest-environment node */
import { mkdtemp, rm, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { createReceiptPreviewCache, encodeReceiptPreview, receiptPreviewKey } from './receipt-image-preview';

it('creates a progressive JPEG without upscaling and puts transparency on white', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'receipt-preview-test-'));
  try {
    const source = path.join(dir, 'small.png');
    await sharp({ create: { width: 128, height: 256, channels: 4, background: '#ff000000' } }).png().toFile(source);
    const output = await encodeReceiptPreview(source);
    const md = await sharp(output).metadata();
    expect(md).toMatchObject({ width: 128, height: 256, format: 'jpeg', isProgressive: true });
    const raw = await sharp(output).raw().toBuffer();
    expect([...raw.subarray(0, 3)]).toEqual([255, 255, 255]);
    const large = path.join(dir, 'large.png');
    await sharp({ create: { width: 2200, height: 3000, channels: 3, background: '#dddddd' } }).png().toFile(large);
    expect(await sharp(await encodeReceiptPreview(large)).metadata()).toMatchObject({ height: 1280, format: 'jpeg' });
    const before = receiptPreviewKey(source, await stat(source));
    await writeFile(source, 'different bytes');
    expect(receiptPreviewKey(source, await stat(source))).not.toBe(before);
    await expect(encodeReceiptPreview(source)).rejects.toThrow();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('shares pending work, rejects unrelated work at capacity, and evicts by bytes', async () => {
  const encode = jest.fn(async (key: string) => Buffer.from(key));
  const cache = createReceiptPreviewCache(5, 1, encode);
  const first = cache.load('abc', 'abc');
  expect(cache.load('abc', 'abc')).toBe(first);
  await expect(cache.load('other', 'other')).resolves.toEqual({ kind: 'busy' });
  await expect(first).resolves.toEqual({ kind: 'image', bytes: Buffer.from('abc') });
  await cache.load('def', 'def');
  expect(cache.peek('abc')).toBeUndefined();
  expect(cache.peek('def')).toEqual(Buffer.from('def'));
  expect(encode).toHaveBeenCalledTimes(2);
});

it('does not cache failures and frees capacity for the next conversion', async () => {
  const cache = createReceiptPreviewCache(5, 1, async () => { throw new Error('invalid image'); });
  await expect(cache.load('bad', 'bad')).resolves.toEqual({ kind: 'unsupported' });
  expect(cache.peek('bad')).toBeUndefined();
  await expect(cache.load('other', 'other')).resolves.toEqual({ kind: 'unsupported' });
});
