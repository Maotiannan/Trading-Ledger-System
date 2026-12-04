import { render, screen } from '@testing-library/react';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { isPdfPreviewSource, PdfPreview } from './pdf-preview';

jest.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
  GlobalWorkerOptions: {},
  getDocument: jest.fn(),
}));

describe('pdf-preview', () => {
  it('detects PDF sources from data URLs, filenames, and encoded upload URLs', () => {
    expect(isPdfPreviewSource('data:application/pdf;base64,JVBERi0=', null)).toBe(true);
    expect(isPdfPreviewSource('/api/upload-image?path=%2Fupload%2Fimages%2Fswifts%2Focr%2Fswift.pdf', null)).toBe(true);
    expect(isPdfPreviewSource('/api/upload-image?path=%2Fupload%2Fimages%2Fswifts%2Focr%2Fasset', 'swift.PDF')).toBe(true);
  });

  it('does not classify normal image sources as PDFs', () => {
    expect(isPdfPreviewSource('data:image/jpeg;base64,abc', null)).toBe(false);
    expect(isPdfPreviewSource('/api/upload-image?path=%2Fupload%2Fimages%2Fswifts%2Focr%2Fswift.jpg', 'swift.jpg')).toBe(false);
  });

  it('translates existing page labels without replacing the canvas, reopening the file, or resetting scroll', async () => {
    const destroy = jest.fn();
    const getContext = jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as never);
    const page = {
      getViewport: ({ scale }: { scale: number }) => ({ width: 500 * scale, height: 800 * scale }),
      render: () => ({ promise: Promise.resolve() }),
      cleanup: jest.fn(),
    };
    const mockGetDocument = jest.mocked(getDocument);
    mockGetDocument.mockReturnValue({ promise: Promise.resolve({ numPages: 2, getPage: async () => page }), destroy } as never);
    try {
      const src = '/api/upload-image?path=test.pdf';
      const view = render(<PdfPreview src={src} tx={(zh) => zh} />);
      await screen.findByText('第 1 页');
      const root = screen.getByTestId('pdf-preview');
      const canvas = root.querySelector('canvas');
      expect(canvas).not.toBeNull();
      root.scrollTop = 300;

      view.rerender(<PdfPreview src={src} tx={(_zh, en) => en} />);
      expect(await screen.findByText('Page 1')).toBeInTheDocument();
      expect(screen.getByText('Page 2')).toBeInTheDocument();
      expect(root.querySelector('canvas')).toBe(canvas);
      expect(root.scrollTop).toBe(300);
      expect(mockGetDocument).toHaveBeenCalledTimes(1);
      expect(destroy).not.toHaveBeenCalled();

      view.rerender(<PdfPreview src="/another.pdf" tx={(_zh, en) => en} />);
      expect(await screen.findByText('Page 1')).toBeInTheDocument();
      expect(root.querySelector('canvas')).not.toBe(canvas);
      expect(mockGetDocument).toHaveBeenCalledTimes(2);
      expect(destroy).toHaveBeenCalledTimes(1);
    } finally {
      getContext.mockRestore();
    }
  });
});
