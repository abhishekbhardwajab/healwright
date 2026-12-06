import { cleanText } from './text.js';

export class DocumentError extends Error {}

/** Largest PDF accepted (the upload itself is capped by the JSON body limit). */
export const MAX_PDF_BYTES = 10 * 1024 * 1024;

/**
 * Text of a PDF, page by page. Uses unpdf (a server build of PDF.js), loaded on
 * first use. Scanned PDFs (images only) have no text layer: they come back empty
 * and the caller says so instead of planning from nothing.
 */
export async function pdfToText(data: Uint8Array): Promise<{ text: string; pages: number }> {
  if (data.byteLength > MAX_PDF_BYTES) throw new DocumentError(`PDF is larger than ${MAX_PDF_BYTES / 1024 / 1024} MB`);
  if (Buffer.from(data.subarray(0, 5)).toString('latin1') !== '%PDF-') throw new DocumentError('This file is not a PDF');
  const { extractText, getDocumentProxy } = await import('unpdf');
  let pdf;
  try { pdf = await getDocumentProxy(new Uint8Array(data)); } catch (e) { throw new DocumentError(`Could not open the PDF: ${(e as Error).message}`); }
  try {
    const { totalPages, text } = await extractText(pdf, { mergePages: false });
    const pages = (text as string[]).map((t) => cleanText(t));
    return { text: pages.join('\n\n').trim(), pages: totalPages };
  } finally {
    await (pdf as unknown as { destroy?: () => Promise<void> }).destroy?.().catch(() => {});
  }
}
