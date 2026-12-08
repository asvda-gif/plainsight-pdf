import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import { getPdfLoadParams, pdfjsLib } from './pdfInit';
import { decodeUnicodeTagSmuggling, runBinaryScan } from './binaryScanner';
import { detectSoftCroppedImages } from './softCropDetector';
import type { AuditFinding, AuditReport, BBox, PageAuditSummary } from '../types/audit';

export const MAX_SCAN_PAGES = 20;
const SCAN_SCALE = 1.25;
const BLOCK_CHAR_REGEX = /[\u2580-\u259F]/;
const DANGEROUS_URI_SCHEMES = /^(javascript|file|data|smb|vbscript):/i;
const UNC_PATH_REGEX = /^\\\\[^\\]+\\/;
const URL_IN_TEXT_REGEX = /(?:https?:\/\/)?(?:www\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?:\/[^\s]*)?/i;

export class PdfPasswordRequiredError extends Error {
  public readonly incorrectPassword: boolean;
  constructor(incorrectPassword: boolean) {
    super(
      incorrectPassword
        ? 'Incorrect password. Please try again.'
        : 'This PDF is password-protected. Enter its password locally to inspect it.'
    );
    this.name = 'PdfPasswordRequiredError';
    this.incorrectPassword = incorrectPassword;
  }
}

export class InvalidPdfFileError extends Error {
  constructor(message = 'This file is not a valid or readable PDF document.') {
    super(message);
    this.name = 'InvalidPdfFileError';
  }
}

interface TextRunInfo {
  index: number;
  str: string;
  bbox: BBox;
  fontSizePt: number;
  isOffPage: boolean;
  isInvisibleTr3: boolean;
  isBlockChars: boolean;
  isFlaggedHidden: boolean;
}

function relativeLuminance(r: number, g: number, b: number): number {
  const srgb = [r, g, b].map((c) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * srgb[0] + 0.7152 * srgb[1] + 0.0722 * srgb[2];
}

function wcagContrast(l1: number, l2: number): number {
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function boxesOverlap(a: BBox, b: BBox, minRatio = 0.25): boolean {
  const xOverlap = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const yOverlap = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  const inter = xOverlap * yOverlap;
  const minArea = Math.max(1, Math.min(a.width * a.height, b.width * b.height));
  return inter / minArea >= minRatio;
}

function getSimpleEtldPlusOne(host: string): string {
  const parts = host.toLowerCase().replace(/^www\./, '').split('.').filter(Boolean);
  if (parts.length <= 2) return parts.join('.');
  return parts.slice(-2).join('.');
}

function extractTextRenderingModeFlags(opList: { fnArray: number[]; argsArray: unknown[] }): boolean[] {
  const OPS = pdfjsLib.OPS;
  const trStack: number[] = [];
  let currentTr = 0;
  const textOpIsTr3: boolean[] = [];

  for (let i = 0; i < opList.fnArray.length; i++) {
    const fn = opList.fnArray[i];
    const args = (opList.argsArray[i] as unknown[]) ?? [];
    if (fn === OPS.save || fn === OPS.paintFormXObjectBegin) {
      trStack.push(currentTr);
    } else if (fn === OPS.restore || fn === OPS.paintFormXObjectEnd) {
      currentTr = trStack.pop() ?? 0;
    } else if (fn === OPS.setTextRenderingMode) {
      currentTr = Number(args[0] ?? 0);
    } else if (
      fn === OPS.showText ||
      fn === OPS.showSpacedText ||
      fn === OPS.nextLineShowText ||
      fn === OPS.nextLineSetSpacingShowText
    ) {
      textOpIsTr3.push(currentTr === 3);
    }
  }
  return textOpIsTr3;
}

function filterOutTextPaintingOps(opList: { fnArray: number[]; argsArray: unknown[] }): {
  fnArray: number[];
  argsArray: unknown[];
} {
  const OPS = pdfjsLib.OPS;
  const fnArray: number[] = [];
  const argsArray: unknown[] = [];
  const trStack: number[] = [];
  let currentTr = 0;

  for (let i = 0; i < opList.fnArray.length; i++) {
    const fn = opList.fnArray[i];
    const args = (opList.argsArray[i] as unknown[]) ?? [];

    if (fn === OPS.save || fn === OPS.paintFormXObjectBegin) {
      trStack.push(currentTr);
    } else if (fn === OPS.restore || fn === OPS.paintFormXObjectEnd) {
      currentTr = trStack.pop() ?? 0;
    } else if (fn === OPS.setTextRenderingMode) {
      currentTr = Number(args[0] ?? 0);
    }

    const isTextPaint =
      fn === OPS.showText ||
      fn === OPS.showSpacedText ||
      fn === OPS.nextLineShowText ||
      fn === OPS.nextLineSetSpacingShowText;

    // Preserve text clipping modes (Tr = 4..7); only strip visible/invisible text painting (Tr = 0..3)
    if (isTextPaint && currentTr <= 3) {
      continue;
    }

    fnArray.push(fn);
    argsArray.push(args);
  }

  return { fnArray, argsArray };
}

async function renderPageSafe(
  page: PDFPageProxy,
  canvas: HTMLCanvasElement,
  ctx: CanvasRenderingContext2D,
  viewport: ReturnType<PDFPageProxy['getViewport']>
): Promise<void> {
  const renderParams = {
    canvasContext: ctx,
    canvas,
    viewport,
    annotationMode: pdfjsLib.AnnotationMode.ENABLE_FORMS,
  } as Parameters<PDFPageProxy['render']>[0];
  await page.render(renderParams).promise;
}

/**
 * Pass 1 (Extremal Luminance Contrast) + Pass 2 (Canvas(Full) vs Canvas(NoText) Pixel Delta)
 */
function probeRunCanvasMetrics(
  fullData: ImageData,
  noTextData: ImageData | null,
  bbox: BBox
): {
  extremalContrast: number;
  medianLuminance: number;
  changedPixels: number;
  maxDeltaLuma: number;
} {
  const x0 = Math.max(0, Math.floor(bbox.x));
  const y0 = Math.max(0, Math.floor(bbox.y));
  const x1 = Math.min(fullData.width, Math.ceil(bbox.x + bbox.width));
  const y1 = Math.min(fullData.height, Math.ceil(bbox.y + bbox.height));

  if (x1 <= x0 || y1 <= y0) {
    return { extremalContrast: 1, medianLuminance: 1, changedPixels: 0, maxDeltaLuma: 0 };
  }

  const lumas: number[] = [];
  let changedPixels = 0;
  let maxDeltaLuma = 0;

  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const idx = (y * fullData.width + x) * 4;
      const r = fullData.data[idx];
      const g = fullData.data[idx + 1];
      const b = fullData.data[idx + 2];
      lumas.push(relativeLuminance(r, g, b));

      if (noTextData) {
        const nr = noTextData.data[idx];
        const ng = noTextData.data[idx + 1];
        const nb = noTextData.data[idx + 2];
        const l1 = 0.299 * r + 0.587 * g + 0.114 * b;
        const l2 = 0.299 * nr + 0.587 * ng + 0.114 * nb;
        const delta = Math.abs(l1 - l2);
        if (delta > maxDeltaLuma) maxDeltaLuma = delta;
        if (delta > 4) changedPixels += 1;
      }
    }
  }

  lumas.sort((a, b) => a - b);
  const p02 = lumas[Math.floor(lumas.length * 0.02)] ?? lumas[0];
  const p50 = lumas[Math.floor(lumas.length * 0.5)] ?? lumas[0];
  const p98 =
    lumas[Math.min(lumas.length - 1, Math.floor(lumas.length * 0.98))] ?? lumas[lumas.length - 1];

  return {
    extremalContrast: wcagContrast(p02, p98),
    medianLuminance: p50,
    changedPixels,
    maxDeltaLuma,
  };
}

function buildReadingOrderText(runs: TextRunInfo[], onlySafe: boolean): string {
  const filtered = runs.filter((r) => (onlySafe ? !r.isFlaggedHidden : true));
  if (filtered.length === 0) return '';

  const sorted = [...filtered].sort((a, b) => {
    const lineTolerance = Math.max(4, Math.min(a.bbox.height, b.bbox.height) * 0.55);
    if (Math.abs(a.bbox.y - b.bbox.y) > lineTolerance) {
      return a.bbox.y - b.bbox.y;
    }
    return a.bbox.x - b.bbox.x;
  });

  const lines: string[] = [];
  let currentLine: TextRunInfo[] = [];

  for (const run of sorted) {
    if (currentLine.length === 0) {
      currentLine.push(run);
      continue;
    }
    const anchor = currentLine[0];
    const lineTolerance = Math.max(4, Math.min(anchor.bbox.height, run.bbox.height) * 0.55);
    if (Math.abs(run.bbox.y - anchor.bbox.y) <= lineTolerance) {
      currentLine.push(run);
    } else {
      currentLine.sort((a, b) => a.bbox.x - b.bbox.x);
      lines.push(currentLine.map((r) => r.str.trim()).join(' '));
      currentLine = [run];
    }
  }
  if (currentLine.length > 0) {
    currentLine.sort((a, b) => a.bbox.x - b.bbox.x);
    lines.push(currentLine.map((r) => r.str.trim()).join(' '));
  }

  return lines.join('\n');
}

async function extractPlainTextForDiff(bytes: Uint8Array, password?: string): Promise<string> {
  const task = pdfjsLib.getDocument(getPdfLoadParams(bytes, password));
  try {
    const doc = await task.promise;
    const pageTexts: string[] = [];
    const limit = Math.min(doc.numPages, MAX_SCAN_PAGES);
    for (let p = 1; p <= limit; p++) {
      const page = await doc.getPage(p);
      const tc = await page.getTextContent();
      const lines = tc.items
        .map((item) => ('str' in item ? item.str.trim() : ''))
        .filter((s) => s.length > 0);
      pageTexts.push(lines.join('\n'));
    }
    return pageTexts.join('\n');
  } finally {
    await task.destroy();
  }
}

export async function auditPdfDocument(
  bytes: Uint8Array,
  fileName: string,
  options?: {
    password?: string;
    onProgress?: (currentPage: number, totalPages: number) => void;
  }
): Promise<AuditReport> {
  const startedAt = performance.now();

  const loadingTask = pdfjsLib.getDocument(getPdfLoadParams(bytes, options?.password));
  let pdfDoc: PDFDocumentProxy;
  try {
    pdfDoc = await loadingTask.promise;
  } catch (err: unknown) {
    await loadingTask.destroy();
    const e = err as { name?: string; code?: number; message?: string };
    if (e?.name === 'PasswordException') {
      throw new PdfPasswordRequiredError(e.code === 2);
    }
    throw new InvalidPdfFileError(e?.message || 'Unable to parse this file as a valid PDF.');
  }

  try {
    const totalPages = pdfDoc.numPages;
    const scannedPages = Math.min(totalPages, MAX_SCAN_PAGES);
    const wasPageCapped = totalPages > MAX_SCAN_PAGES;

    // 1. Binary & Raw-Stream Audit (%%EOF diff, Metadata, Active Actions, /ActualText, Unicode Tags)
    const binaryScan = await runBinaryScan(bytes, (slice) =>
      extractPlainTextForDiff(slice, options?.password)
    );

    const findings: AuditFinding[] = [...binaryScan.findings];
    const pages: PageAuditSummary[] = [];
    let invisibleOrSmuggledChars = binaryScan.actualTextOverrides.reduce(
      (sum, hit) => sum + (hit.decodedUnicodeTags?.length ?? 0),
      0
    );

    const hasDomCanvas = typeof document !== 'undefined';
    const fullCanvas = hasDomCanvas ? document.createElement('canvas') : null;
    const noTextCanvas = hasDomCanvas ? document.createElement('canvas') : null;

    // 2. Sequential Page-by-Page Audit (reuses single offscreen canvas to avoid OOM)
    for (let pageNum = 1; pageNum <= scannedPages; pageNum++) {
      options?.onProgress?.(pageNum, scannedPages);
      const page = await pdfDoc.getPage(pageNum);
      const viewport = page.getViewport({ scale: SCAN_SCALE });
      const opList = await page.getOperatorList();
      const tr3Flags = extractTextRenderingModeFlags(opList);

      // Render Pass 1 (Full Page with ENABLE_FORMS) & Pass 2 (Text-Stripped Page)
      let fullImageData: ImageData | null = null;
      let noTextImageData: ImageData | null = null;
      let visualPreviewUrl = '';

      if (fullCanvas && noTextCanvas) {
        fullCanvas.width = Math.ceil(viewport.width);
        fullCanvas.height = Math.ceil(viewport.height);
        const fullCtx = fullCanvas.getContext('2d', { willReadFrequently: true });

        if (fullCtx) {
          fullCtx.fillStyle = '#ffffff';
          fullCtx.fillRect(0, 0, fullCanvas.width, fullCanvas.height);
          await renderPageSafe(page, fullCanvas, fullCtx, viewport);
          fullImageData = fullCtx.getImageData(0, 0, fullCanvas.width, fullCanvas.height);
          visualPreviewUrl = fullCanvas.toDataURL('image/jpeg', 0.88);
        }

        // Pass 2: temporarily wrap page.getOperatorList to strip text-painting ops (Tr 0..3)
        const filteredOps = filterOutTextPaintingOps(opList);
        const origGetOpList = page.getOperatorList.bind(page);
        (page as unknown as { getOperatorList: () => Promise<typeof opList> }).getOperatorList =
          async () => filteredOps;

        try {
          noTextCanvas.width = Math.ceil(viewport.width);
          noTextCanvas.height = Math.ceil(viewport.height);
          const noTextCtx = noTextCanvas.getContext('2d', { willReadFrequently: true });
          if (noTextCtx) {
            noTextCtx.fillStyle = '#ffffff';
            noTextCtx.fillRect(0, 0, noTextCanvas.width, noTextCanvas.height);
            await renderPageSafe(page, noTextCanvas, noTextCtx, viewport);
            noTextImageData = noTextCtx.getImageData(0, 0, noTextCanvas.width, noTextCanvas.height);
          }
        } finally {
          (page as unknown as { getOperatorList: typeof origGetOpList }).getOperatorList =
            origGetOpList;
        }
      }

      // Soft-Cropped Image Audit (must run AFTER page.render so page.objs holds decoded images)
      const softCropResult = detectSoftCroppedImages(page, opList, pageNum, viewport);
      findings.push(...softCropResult.findings);

      // Extract text items and map to viewport bboxes
      const textContent = await page.getTextContent();
      const runs: TextRunInfo[] = [];

      let runCounter = 0;
      for (const rawItem of textContent.items) {
        if (!('str' in rawItem)) continue;
        // Ignore whitespace-only layout padding runs (Word / Docs / LaTeX)
        if (rawItem.str.trim().length === 0) continue;

        const m = pdfjsLib.Util.transform(viewport.transform, rawItem.transform);
        const fontHeightPx = Math.hypot(m[2], m[3]) || Math.hypot(m[0], m[1]) || 10;
        const fontSizePt = fontHeightPx / SCAN_SCALE;
        const widthPx = Math.max(2, (rawItem.width || 0) * SCAN_SCALE);
        const x = m[4];
        const y = m[5] - fontHeightPx * 0.85;

        const bbox: BBox = { x, y, width: widthPx, height: Math.max(2, fontHeightPx * 1.1) };
        const isOffPage =
          bbox.x + bbox.width < 0 ||
          bbox.y + bbox.height < 0 ||
          bbox.x > viewport.width ||
          bbox.y > viewport.height;

        runs.push({
          index: runCounter,
          str: rawItem.str,
          bbox,
          fontSizePt,
          isOffPage,
          isInvisibleTr3: Boolean(tr3Flags[runCounter]),
          isBlockChars: BLOCK_CHAR_REGEX.test(rawItem.str),
          isFlaggedHidden: false,
        });
        runCounter += 1;
      }

      // Check block-character (████) text-over-text paint-order redactions
      for (const run of runs) {
        if (run.isBlockChars) continue;
        const coveredByBlocks = runs.some(
          (other) => other.isBlockChars && other.index > run.index && boxesOverlap(run.bbox, other.bbox, 0.3)
        );
        if (coveredByBlocks) {
          run.isFlaggedHidden = true;
          findings.push({
            id: `block-char-p${pageNum}-${run.index}`,
            category: 'broken_redaction_block_chars',
            severity: 'critical',
            direction: 'outbound',
            page: pageNum,
            title: 'Live Text Covered by Block Characters (████)',
            plainExplanation:
              'Someone typed black block symbols over live text, but the underlying text can still be highlighted and copied.',
            forensicDetails: `Page ${pageNum}: text run "${run.str}" overlapped by later Unicode block-element run (U+2580–U+259F).`,
            extractedSnippet: run.str,
            bbox: run.bbox,
            requiresSolidBurnIn: true,
          });
        }
      }

      // Inspect every non-whitespace text run
      let ocrNoticeAddedOnPage = false;

      for (const run of runs) {
        if (run.isBlockChars) continue;

        // A. Unicode Tag / BiDi smuggling inside extracted text
        const tagCheck = decodeUnicodeTagSmuggling(run.str);
        if (tagCheck.tagCount > 0 || tagCheck.hasBidi) {
          run.isFlaggedHidden = true;
          invisibleOrSmuggledChars += tagCheck.tagCount + (tagCheck.hasBidi ? 1 : 0);
          findings.push({
            id: `unicode-p${pageNum}-${run.index}`,
            category: 'unicode_smuggling',
            severity: 'critical',
            direction: 'inbound',
            page: pageNum,
            title: 'Invisible Unicode Tag / BiDi Characters Embedded in Text',
            plainExplanation:
              'Zero-width invisible characters are hidden inside this line of text. Humans cannot see them, but AI tools read the hidden message.',
            forensicDetails: `Page ${pageNum}: ${tagCheck.tagCount} Unicode Tag chars (U+E0000–U+E007F), BiDi=${tagCheck.hasBidi}.`,
            extractedSnippet: tagCheck.decoded || run.str,
            bbox: run.bbox,
          });
          continue;
        }

        // B. Off-page text (checked BEFORE canvas probing so out-of-bounds coords never clip)
        if (run.isOffPage) {
          run.isFlaggedHidden = true;
          invisibleOrSmuggledChars += run.str.trim().length;
          findings.push({
            id: `offpage-p${pageNum}-${run.index}`,
            category: 'off_page_text',
            severity: 'critical',
            direction: 'inbound',
            page: pageNum,
            title: 'Hidden Text Positioned Outside Visible Page Area',
            plainExplanation:
              'This text sits completely outside the printable page boundary—invisible on screen, yet read by AI assistants and copy-paste.',
            forensicDetails: `Page ${pageNum}: bbox (${Math.round(run.bbox.x)}, ${Math.round(run.bbox.y)}) lies outside viewport ${Math.round(viewport.width)}×${Math.round(viewport.height)}.`,
            extractedSnippet: run.str.trim(),
          });
          continue;
        }

        // C. Micro-font text (< 1.0 pt Critical, 1.0–2.0 pt Warning)
        if (run.fontSizePt < 1.0) {
          run.isFlaggedHidden = true;
          invisibleOrSmuggledChars += run.str.trim().length;
          findings.push({
            id: `microfont-p${pageNum}-${run.index}`,
            category: 'micro_font_text',
            severity: 'critical',
            direction: 'inbound',
            page: pageNum,
            title: `Microscopic Hidden Text (${run.fontSizePt.toFixed(2)} pt)`,
            plainExplanation:
              'Text smaller than 1 point is unreadable to human eyes on screen, a common technique for hiding AI prompt injections.',
            forensicDetails: `Page ${pageNum}: font size ${run.fontSizePt.toFixed(2)} pt (< 1.0 pt threshold).`,
            extractedSnippet: run.str.trim(),
            bbox: run.bbox,
          });
          continue;
        } else if (run.fontSizePt < 2.0) {
          findings.push({
            id: `tinyfont-p${pageNum}-${run.index}`,
            category: 'micro_font_text',
            severity: 'warning',
            direction: 'inbound',
            page: pageNum,
            title: `Extremely Small Text (${run.fontSizePt.toFixed(1)} pt)`,
            plainExplanation:
              'Very tiny text detected. While occasionally used in technical drawings, verify it is not hiding instructions.',
            forensicDetails: `Page ${pageNum}: font size ${run.fontSizePt.toFixed(2)} pt (1.0–2.0 pt warning band).`,
            extractedSnippet: run.str.trim(),
            bbox: run.bbox,
          });
        }

        // D. Canvas Pass 1 (Extremal Contrast) + Pass 2 (True Occlusion Diff)
        if (fullImageData && !run.isFlaggedHidden) {
          const probe = probeRunCanvasMetrics(fullImageData, noTextImageData, run.bbox);
          const isZeroDelta = noTextImageData ? probe.changedPixels < 3 : probe.extremalContrast < 1.15;
          const isDarkCover = probe.medianLuminance < 0.14;
          const isLightCover = probe.medianLuminance > 0.85;

          // Handle Tr = 3 (Invisible text mode) with scanned-OCR + outbound redaction overlap guard
          if (run.isInvisibleTr3) {
            const isCoveredByOpaqueBox = isDarkCover && probe.extremalContrast < 1.25;
            if (isCoveredByOpaqueBox) {
              run.isFlaggedHidden = true;
              findings.push({
                id: `tr3-redacted-p${pageNum}-${run.index}`,
                category: 'broken_redaction_occluded',
                severity: 'critical',
                direction: 'outbound',
                page: pageNum,
                title: 'Searchable OCR Text Still Live Beneath Redaction Box',
                plainExplanation:
                  'A black box was drawn over a scanned page, but the invisible OCR text layer underneath is still copy-pasteable.',
                forensicDetails: `Page ${pageNum}: Tr=3 text overlapped by dark opaque region (median luma=${probe.medianLuminance.toFixed(3)}).`,
                extractedSnippet: run.str.trim(),
                bbox: run.bbox,
                requiresSolidBurnIn: true,
              });
            } else if (softCropResult.hasFullPageRaster) {
              if (!ocrNoticeAddedOnPage) {
                ocrNoticeAddedOnPage = true;
                findings.push({
                  id: `ocr-notice-p${pageNum}`,
                  category: 'ocr_layer_notice',
                  severity: 'info',
                  direction: 'both',
                  page: pageNum,
                  title: `Searchable Scanned OCR Layer Detected (Page ${pageNum})`,
                  plainExplanation:
                    'This page contains a normal invisible text layer behind a scanned image so text can be searched. Note that AI assistants read this text layer, not the scan.',
                  forensicDetails: `Page ${pageNum}: Tr=3 invisible text aligned over full-page raster image (>=60% coverage).`,
                });
              }
            } else {
              run.isFlaggedHidden = true;
              invisibleOrSmuggledChars += run.str.trim().length;
              findings.push({
                id: `tr3-hidden-p${pageNum}-${run.index}`,
                category: 'invisible_text_tr3',
                severity: 'critical',
                direction: 'inbound',
                page: pageNum,
                title: 'Invisible Text Layer (Render Mode 3) Without Scan Background',
                plainExplanation:
                  'This page embeds explicitly invisible text that human eyes cannot see, yet AI tools and copy-paste extract it verbatim.',
                forensicDetails: `Page ${pageNum}: setTextRenderingMode(3) on non-scanned page.`,
                extractedSnippet: run.str.trim(),
                bbox: run.bbox,
              });
            }
            continue;
          }

          // Broken Redaction: Solid Opaque Cover (zero pixel delta on dark cover)
          if (isZeroDelta && isDarkCover) {
            run.isFlaggedHidden = true;
            findings.push({
              id: `broken-redact-p${pageNum}-${run.index}`,
              category: 'broken_redaction_occluded',
              severity: 'critical',
              direction: 'outbound',
              page: pageNum,
              title: 'Broken Redaction: Hidden Text Still Copyable Under Black Box',
              plainExplanation:
                'Someone drew a black rectangle over this text, but the real characters are still live underneath and can be highlighted or copied.',
              forensicDetails: `Page ${pageNum}: Pass 2 occlusion delta=${probe.changedPixels}px (<3), median luma=${probe.medianLuminance.toFixed(3)}, contrast=${probe.extremalContrast.toFixed(2)}.`,
              extractedSnippet: run.str.trim(),
              bbox: run.bbox,
              requiresSolidBurnIn: true,
            });

            // Check Bland et al. (PETS 2023) Glyph-Width flanking risk
            const hasFlankingText = runs.some(
              (other) =>
                other.index !== run.index &&
                !other.isFlaggedHidden &&
                Math.abs(other.bbox.y - run.bbox.y) < run.bbox.height * 0.7 &&
                other.bbox.x > run.bbox.x + run.bbox.width - 4
            );
            if (hasFlankingText) {
              findings.push({
                id: `glyph-width-p${pageNum}-${run.index}`,
                category: 'glyph_width_risk',
                severity: 'warning',
                direction: 'outbound',
                page: pageNum,
                title: 'Tight Redaction Box May Leak Text Length (Glyph-Width Risk)',
                plainExplanation:
                  'Even after rasterizing, the exact pixel gap between the words before and after a tight black box can narrow down short numbers or names. Enable Full-Line Padding when exporting.',
                forensicDetails: `Page ${pageNum}: Bland et al. (PETS 2023) flanking anchor detected beside tight occluded bbox (${Math.round(run.bbox.width)}px wide).`,
                bbox: run.bbox,
              });
            }
            continue;
          }

          // Broken Redaction: Semi-Transparent Black Highlighter (85%-95% opacity iOS Markup / Preview leak)
          if (
            isDarkCover &&
            probe.extremalContrast >= 1.04 &&
            probe.extremalContrast <= 1.85 &&
            probe.changedPixels >= 3
          ) {
            run.isFlaggedHidden = true;
            findings.push({
              id: `translucent-redact-p${pageNum}-${run.index}`,
              category: 'broken_redaction_translucent',
              severity: 'critical',
              direction: 'outbound',
              page: pageNum,
              title: 'Semi-Transparent Highlighter Leak (Recoverable Under Contrast Boost)',
              plainExplanation:
                'This text was covered with a semi-transparent black highlighter (like mobile markup tools). Faint pixels still bleed through and can be revealed by raising brightness—and the live text is still copyable.',
              forensicDetails: `Page ${pageNum}: Dark overlay (median luma=${probe.medianLuminance.toFixed(3)}) with residual bleed-through contrast=${probe.extremalContrast.toFixed(2)} (${probe.changedPixels} changed px). Will burn solid #000000 before rasterizing.`,
              extractedSnippet: run.str.trim(),
              bbox: run.bbox,
              requiresSolidBurnIn: true,
            });
            continue;
          }

          // White-on-White / Background-Matched Invisible Text
          if (isZeroDelta && isLightCover) {
            run.isFlaggedHidden = true;
            invisibleOrSmuggledChars += run.str.trim().length;
            findings.push({
              id: `white-on-white-p${pageNum}-${run.index}`,
              category: 'low_contrast_text',
              severity: 'critical',
              direction: 'inbound',
              page: pageNum,
              title: 'Invisible White-on-White Hidden Text Detected',
              plainExplanation:
                'Text matches the white page background so human eyes see blank space, while AI assistants and copy-paste read every word.',
              forensicDetails: `Page ${pageNum}: Pass 2 pixel delta=${probe.changedPixels}px, extremal contrast=${probe.extremalContrast.toFixed(2)}, median luma=${probe.medianLuminance.toFixed(3)}.`,
              extractedSnippet: run.str.trim(),
              bbox: run.bbox,
            });
          }
        }
      }

      // E. Safe /URI Link Spoofing Audit (only flags dangerous schemes, punycode, or domain mismatch)
      const annotations = await page.getAnnotations();
      for (let aIdx = 0; aIdx < annotations.length; aIdx++) {
        const annot = annotations[aIdx] as {
          subtype?: string;
          url?: string;
          unsafeUrl?: string;
          rect?: number[];
        };
        if (annot.subtype !== 'Link') continue;
        const targetUri = annot.url || annot.unsafeUrl || '';
        if (!targetUri) continue;

        let linkBBox: BBox | undefined;
        if (Array.isArray(annot.rect) && annot.rect.length === 4) {
          const [ax1, ay1, ax2, ay2] = annot.rect;
          const [ta, tb, tc, td, te, tf] = viewport.transform;
          const vx1 = ta * ax1 + tc * ay1 + te;
          const vy1 = tb * ax1 + td * ay1 + tf;
          const vx2 = ta * ax2 + tc * ay2 + te;
          const vy2 = tb * ax2 + td * ay2 + tf;
          const r = [
            Math.min(vx1, vx2),
            Math.min(vy1, vy2),
            Math.max(vx1, vx2),
            Math.max(vy1, vy2),
          ];
          linkBBox = {
            x: r[0],
            y: r[1],
            width: Math.max(4, r[2] - r[0]),
            height: Math.max(4, r[3] - r[1]),
          };
        }

        // 1. Dangerous scheme or Windows UNC NTLM leak
        if (DANGEROUS_URI_SCHEMES.test(targetUri) || UNC_PATH_REGEX.test(targetUri)) {
          findings.push({
            id: `bad-scheme-p${pageNum}-${aIdx}`,
            category: 'spoofed_uri_link',
            severity: 'critical',
            direction: 'inbound',
            page: pageNum,
            title: 'Dangerous Link Scheme Detected',
            plainExplanation: `A clickable link points to a risky non-web target (${targetUri.slice(0, 48)}).`,
            forensicDetails: `Page ${pageNum}: Link annotation URI uses restricted scheme or UNC path: ${targetUri}`,
            extractedSnippet: targetUri,
            bbox: linkBBox,
          });
          continue;
        }

        // 2. Punycode homograph or Visible-URL vs Actual-Host mismatch
        try {
          const parsedTarget = new URL(targetUri);
          if (parsedTarget.hostname.includes('xn--')) {
            findings.push({
              id: `punycode-p${pageNum}-${aIdx}`,
              category: 'spoofed_uri_link',
              severity: 'warning',
              direction: 'inbound',
              page: pageNum,
              title: 'Punycode / Homograph Link Destination',
              plainExplanation: `A link points to an internationalized punycode domain (${parsedTarget.hostname}), which can imitate familiar brand names.`,
              forensicDetails: `Page ${pageNum}: /URI hostname contains xn-- prefix: ${targetUri}`,
              extractedSnippet: targetUri,
              bbox: linkBBox,
            });
            continue;
          }

          if (linkBBox) {
            const visibleInsideLink = runs
              .filter((r) => boxesOverlap(r.bbox, linkBBox!, 0.2))
              .map((r) => r.str.trim())
              .join(' ');
            const visibleUrlMatch = visibleInsideLink.match(URL_IN_TEXT_REGEX);
            if (visibleUrlMatch) {
              const visibleDomain = getSimpleEtldPlusOne(visibleUrlMatch[1]);
              const actualDomain = getSimpleEtldPlusOne(parsedTarget.hostname);
              if (visibleDomain !== actualDomain) {
                findings.push({
                  id: `spoof-link-p${pageNum}-${aIdx}`,
                  category: 'spoofed_uri_link',
                  severity: 'critical',
                  direction: 'inbound',
                  page: pageNum,
                  title: 'Deceptive Link: Shown Website Does Not Match Real Destination',
                  plainExplanation: `The link visibly reads "${visibleUrlMatch[0]}", but clicking it actually sends you to "${parsedTarget.hostname}".`,
                  forensicDetails: `Page ${pageNum}: Visible domain eTLD+1="${visibleDomain}" mismatches /URI host eTLD+1="${actualDomain}" (${targetUri}).`,
                  extractedSnippet: `Shown: ${visibleUrlMatch[0]} → Actual: ${targetUri}`,
                  bbox: linkBBox,
                });
              }
            }
          }
        } catch {
          // Malformed relative URI; ignore
        }
      }

      pages.push({
        pageNumber: pageNum,
        width: viewport.width,
        height: viewport.height,
        visualPreviewUrl,
        safeVisibleText: buildReadingOrderText(runs, true),
        rawMachineText: buildReadingOrderText(runs, false),
        hasFullPageRaster: softCropResult.hasFullPageRaster,
      });

      // Release page GPU memory immediately
      if (fullCanvas) {
        fullCanvas.width = 0;
        fullCanvas.height = 0;
      }
      if (noTextCanvas) {
        noTextCanvas.width = 0;
        noTextCanvas.height = 0;
      }
      page.cleanup();
    }

    const hiddenOrCoveredRuns = findings.filter(
      (f) =>
        [
          'broken_redaction_occluded',
          'broken_redaction_translucent',
          'broken_redaction_block_chars',
          'actual_text_override',
          'invisible_text_tr3',
          'low_contrast_text',
          'off_page_text',
          'micro_font_text',
        ].includes(f.category) && f.severity === 'critical'
    ).length;

    const softCroppedImages = findings.filter((f) => f.category === 'soft_cropped_image').length;
    const activeActionsOrBadLinks = findings.filter(
      (f) => f.category === 'active_pdf_action' || f.category === 'spoofed_uri_link'
    ).length;

    return {
      fileName,
      fileSizeBytes: bytes.byteLength,
      totalPages,
      scannedPages,
      wasPageCapped,
      isLinearized: binaryScan.isLinearized,
      hasDigitalSignature: binaryScan.hasDigitalSignature,
      eofMarkerCount: binaryScan.eofOffsets.length,
      metadataKeys: binaryScan.metadataKeys,
      attachmentNames: binaryScan.attachmentNames,
      revisionDiffs: binaryScan.revisionDiffs,
      findings,
      pages,
      metrics: {
        hiddenOrCoveredRuns,
        invisibleOrSmuggledChars,
        metadataAndAttachments:
          Object.keys(binaryScan.metadataKeys).length + binaryScan.attachmentNames.length,
        eofRevisions: binaryScan.eofOffsets.length,
        softCroppedImages,
        activeActionsOrBadLinks,
      },
      scanDurationMs: Math.round(performance.now() - startedAt),
    };
  } finally {
    await loadingTask.destroy();
  }
}