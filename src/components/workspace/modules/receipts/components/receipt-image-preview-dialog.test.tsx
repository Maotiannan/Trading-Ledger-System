'use client';

import { fireEvent, render, screen } from '@testing-library/react';
import { ReceiptImagePreviewDialog } from './receipt-image-preview-dialog';

describe('ReceiptImagePreviewDialog', () => {
  const image = { url: '/api/receipt?action=preview-image&receiptId=first', originalUrl: '/api/upload-image?path=first', alt: 'Receipt image', orderNo: 'AB-13B', invNo: '-', creator: '-' };
  const en = (_zh: string, english: string) => english;

  it('keeps the original link explicit and resets the loading state for another receipt', () => {
    const dismiss = jest.fn();
    const { rerender } = render(<ReceiptImagePreviewDialog image={image} tx={en} onOpenChange={dismiss} />);
    expect(screen.getByRole('status')).toHaveTextContent('Loading preview');
    expect(screen.getByRole('link', { name: 'View original' })).toHaveAttribute('href', image.originalUrl);
    const preview = screen.getByAltText(image.alt);
    expect(preview).toHaveAttribute('decoding', 'async');
    fireEvent.error(preview);
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load the preview');
    expect(screen.queryByAltText(image.alt)).not.toBeInTheDocument();
    rerender(<ReceiptImagePreviewDialog image={{ ...image, url: '/api/receipt?action=preview-image&receiptId=second' }} tx={en} onOpenChange={dismiss} />);
    expect(screen.getByRole('status')).toHaveTextContent('Loading preview');
    fireEvent.load(screen.getByAltText(image.alt));
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
  it('shows binding metadata instead of the stored file name', () => {
    render(
      <ReceiptImagePreviewDialog
        image={{
          url: '/upload/images/receipts/ocr/ab.jpg',
          alt: 'Receipt image',
          orderNo: 'AB-13B',
          invNo: 'Un_Associated',
          creator: 'Pikin',
        }}
        onOpenChange={jest.fn()}
      />,
    );

    expect(screen.getByText('已绑定ORDER NO：AB-13B')).toBeInTheDocument();
    expect(screen.getByText('已绑定发票号：Un_Associated')).toBeInTheDocument();
    expect(screen.getByText('创建者：Pikin')).toBeInTheDocument();
    expect(screen.queryByText(/IMG_20260506_172643/)).not.toBeInTheDocument();
  });

  it('uses provided translations for English UI', () => {
    render(
      <ReceiptImagePreviewDialog
        image={{
          url: '/upload/images/receipts/ocr/ab.jpg',
          alt: 'Receipt image',
          orderNo: 'AB-13B',
          invNo: 'Un_Associated',
          creator: 'Pikin',
        }}
        tx={(_zh, en) => en}
        onOpenChange={jest.fn()}
      />,
    );

    expect(screen.getByText('Bound ORDER NO: AB-13B')).toBeInTheDocument();
    expect(screen.getByText('Bound invoice: Un_Associated')).toBeInTheDocument();
    expect(screen.getByText('Creator: Pikin')).toBeInTheDocument();
  });
});
