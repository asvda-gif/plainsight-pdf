import * as pdfjsLib from 'pdfjs-dist';

let initialized = false;

export const LOCAL_PDFJS_CONFIG = {
  workerSrc: '/pdfjs/pdf.worker.min.mjs',
  cMapUrl: '/pdfjs/cmaps/',
  cMapPacked: true,
  standardFontDataUrl: '/pdfjs/standard_fonts/',
} as const;

export function initPdfWorker(): void {
  if (initialized) return;
  pdfjsLib.GlobalWorkerOptions.workerSrc = LOCAL_PDFJS_CONFIG.workerSrc;
  initialized = true;
}

/**
 * Eagerly warms up the local PDF worker in the background on page mount
 * so toggling Airplane Mode before the first upload never fails.
 */
export async function prewarmPdfWorker(): Promise<boolean> {
  initPdfWorker();
  try {
    const res = await fetch(LOCAL_PDFJS_CONFIG.workerSrc, { cache: 'force-cache' });
    return res.ok;
  } catch {
    return false;
  }
}

export function getPdfLoadParams(
  data: Uint8Array,
  password?: string
): Parameters<typeof pdfjsLib.getDocument>[0] {
  initPdfWorker();
  return {
    data: data.slice(), // pass a defensive copy because pdf.js transfers the buffer
    password,
    cMapUrl: LOCAL_PDFJS_CONFIG.cMapUrl,
    cMapPacked: LOCAL_PDFJS_CONFIG.cMapPacked,
    standardFontDataUrl: LOCAL_PDFJS_CONFIG.standardFontDataUrl,
    useSystemFonts: false,
     };
}

export { pdfjsLib };