import { PDFDocument } from 'pdf-lib';
import { auditPdfDocument } from '../engine/auditEngine';
import { decodeUnicodeTagSmuggling } from '../engine/binaryScanner';
import { getPdfLoadParams, pdfjsLib } from '../engine/pdfInit';
import type {
  AiTextExportOptions,
  AuditFinding,
  AuditReport,
  BBox,
  ShareExportOptions,
  VerificationReceipt,
} from '../types/audit';

export interface SafeShareExportResult {
  bytes: Uint8Array;
  fileName: string;
  receipt: VerificationReceipt;
}

export interface SafeAiTextExportResult {
  text: string;
  fileName: string;
  receipt: VerificationReceipt;
}

/**
 * Converts a canvas to JPEG bytes without calling fetch(data:...) so strict
 * zero-egress CSP (connect-src 'self' blob:) never blocks export.
 */
async function canvasToJpegBytes(canvas: HTMLCanvasElement, quality: number): Promise<Uint8Array> {
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (b) => {
        if (b) resolve(b);
        else reject(new Error('Canvas JPEG encoding failed.'));
      },
      'image/jpeg',
      quality
    );
  });
  return new Uint8Array(await blob.arrayBuffer());
}

function stripPdfExtension(name: string): string {
  return name.replace(/\.pdf$/i, '');
}

/**
 * Computes solid #000000 burn-in boxes in export-canvas pixel coordinates for a single page.
 * When antiGlyphWidthFullLine is enabled, extends flagged boxes horizontally to destroy
 * right-hand flanking anchors (mitigating Bland et al. PETS 2023 Raster Width attacks).
 */
function buildPageBurnInRects(
  report: AuditReport,
  pageNumber: number,
  exportWidth: number,
  exportHeight: number,
  options: ShareExportOptions
): BBox[] {
  const rects: BBox[] = [];
  const pageSummary = report.pages.find((p) => p.pageNumber === pageNumber);
  const scaleX = pageSummary && pageSummary.width > 0 ? exportWidth / pageSummary.width : 1;
  const scaleY = pageSummary && pageSummary.height > 0 ? exportHeight / pageSummary.height : 1;
  const padPx = Math.max(3, Math.round(exportWidth * 0.005));
  const rightMarginPx = Math.round(exportWidth * 0.05);

  // 1. Confirmed broken / semi-transparent / block-char redactions from audit
  const burnInFindings = report.findings.filter(
    (f) => f.page === pageNumber && f.requiresSolidBurnIn && f.bbox
  );

  for (const finding of burnInFindings) {
    const b = finding.bbox!;
    let x = Math.max(0, b.x * scaleX - padPx);
    const y = Math.max(0, b.y * scaleY - padPx);
    let width = b.width * scaleX + padPx * 2;
    const height = b.height * scaleY + padPx * 2;

    if (options.antiGlyphWidthFullLine) {
      // Destroy both flanking gap accuracy and right-hand anchor by extending to right margin
      const leftConsume = Math.round(exportWidth * 0.025);
      x = Math.max(0, x - leftConsume);
      width = Math.max(width, exportWidth - rightMarginPx - x);
    }

    rects.push({ x, y, width, height });
  }

  // 2. Optional user-drawn manual redactions (normalized 0..1 coordinates)
  const manualBoxes = options.manualRedactions?.[pageNumber] ?? [];
  for (const box of manualBoxes) {
    let x = Math.max(0, box.x * exportWidth);
    const y = Math.max(0, box.y * exportHeight);
    let width = Math.max(4, box.width * exportWidth);
    const height = Math.max(4, box.height * exportHeight);

    if (options.antiGlyphWidthFullLine) {
      width = Math.max(width, exportWidth - rightMarginPx - x);
    }

    rects.push({ x, y, width, height });
  }

  return rects;
}

/**
 * Safe-to-Share PDF Exporter:
 * Rasterizes every page sequentially, burns solid #000000 over leaky redactions,
 * strips all metadata/attachments/revisions, and automatically re-audits the output
 * bytes before unlocking download.
 */
export async function exportSafeToSharePdf(
  sourceBytes: Uint8Array,
  report: AuditReport,
  options: ShareExportOptions,
  extra?: {
    password?: string;
    onProgress?: (currentPage: number, totalPages: number, stage: 'rasterizing' | 'verifying') => void;
  }
): Promise<SafeShareExportResult> {
  const loadingTask = pdfjsLib.getDocument(getPdfLoadParams(sourceBytes, extra?.password));
  const srcDoc = await loadingTask.promise;

  // CRITICAL: updateMetadata: false prevents pdf-lib from injecting Producer/Creator/Dates
  const outDoc = await PDFDocument.create({ updateMetadata: false });
  const canvas = document.createElement('canvas');

  try {
    const scale = options.dpi / 72;
    const total = srcDoc.numPages;

    for (let pageNum = 1; pageNum <= total; pageNum++) {
      extra?.onProgress?.(pageNum, total, 'rasterizing');
      const page = await srcDoc.getPage(pageNum);
      const baseViewport = page.getViewport({ scale: 1 });
      const exportViewport = page.getViewport({ scale });

      canvas.width = Math.ceil(exportViewport.width);
      canvas.height = Math.ceil(exportViewport.height);
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        throw new Error('Could not initialize 2D canvas context for raster export.');
      }

      // White opaque backdrop (eliminates alpha transparency artifacts in JPEG)
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      const renderParams = {
        canvasContext: ctx,
        canvas,
        viewport: exportViewport,
        annotationMode: pdfjsLib.AnnotationMode.ENABLE_FORMS,
      } as Parameters<typeof page.render>[0];
      await page.render(renderParams).promise;

      // Burn solid 100% opaque #000000 over leaky/translucent redactions & manual boxes
      const burnRects = buildPageBurnInRects(report, pageNum, canvas.width, canvas.height, options);
      if (burnRects.length > 0) {
        ctx.fillStyle = '#000000';
        for (const r of burnRects) {
          ctx.fillRect(r.x, r.y, r.width, r.height);
        }
      }

      const jpegBytes = await canvasToJpegBytes(canvas, options.jpegQuality);
      const embeddedJpg = await outDoc.embedJpg(jpegBytes);
      const outPage = outDoc.addPage([baseViewport.width, baseViewport.height]);
      outPage.drawImage(embeddedJpg, {
        x: 0,
        y: 0,
        width: baseViewport.width,
        height: baseViewport.height,
      });

      // Immediately release page canvas GPU memory
      canvas.width = 0;
      canvas.height = 0;
      page.cleanup();
    }
  } finally {
    canvas.width = 0;
    canvas.height = 0;
    await loadingTask.destroy();
  }

  // Strip /Info trailer pointer completely so metadata count verifies at 0
  outDoc.context.trailerInfo.Info = undefined;
  const cleanBytes = new Uint8Array(await outDoc.save({ useObjectStreams: false }));

  // Mandatory Post-Export Re-Verification Gate
  extra?.onProgress?.(report.totalPages, report.totalPages, 'verifying');
  const fileName = `${stripPdfExtension(report.fileName)}_plainsight_safe.pdf`;
  const afterReport = await auditPdfDocument(cleanBytes, fileName);

  const survivingTextLength = afterReport.pages.reduce(
    (sum, p) => sum + p.rawMachineText.trim().length,
    0
  );

  const failures: string[] = [];
  if (survivingTextLength > 0) failures.push(`${survivingTextLength} live text chars survived`);
  if (afterReport.metrics.hiddenOrCoveredRuns > 0) {
    failures.push(`${afterReport.metrics.hiddenOrCoveredRuns} hidden runs survived`);
  }
  if (afterReport.metrics.invisibleOrSmuggledChars > 0) {
    failures.push(`${afterReport.metrics.invisibleOrSmuggledChars} smuggled chars survived`);
  }
  if (afterReport.metrics.metadataAndAttachments > 0) {
    failures.push(`${afterReport.metrics.metadataAndAttachments} metadata keys survived`);
  }
  if (afterReport.metrics.eofRevisions > 1) {
    failures.push(`${afterReport.metrics.eofRevisions} %%EOF markers survived`);
  }
  if (afterReport.metrics.softCroppedImages > 0) {
    failures.push(`${afterReport.metrics.softCroppedImages} soft-cropped images survived`);
  }
  if (afterReport.metrics.activeActionsOrBadLinks > 0) {
    failures.push(`${afterReport.metrics.activeActionsOrBadLinks} active actions/links survived`);
  }

  const receipt: VerificationReceipt = {
    passed: failures.length === 0,
    failureReason: failures.length > 0 ? `Verification failed: ${failures.join('; ')}.` : undefined,
    exportType: 'safe-to-share-pdf',
    outputSizeBytes: cleanBytes.byteLength,
    before: { ...report.metrics },
    after: { ...afterReport.metrics },
  };

  return { bytes: cleanBytes, fileName, receipt };
}

function quarantineLabelForFinding(f: AuditFinding): string {
  const pageTag = f.page ? ` — Page ${f.page}` : '';
  switch (f.category) {
    case 'actual_text_override':
      return `[STRIPPED BY PLAINSIGHT: Split-View Semantic Override${pageTag}]`;
    case 'unicode_smuggling':
      return `[STRIPPED BY PLAINSIGHT: Invisible Unicode Tag / BiDi Payload${pageTag}]`;
    case 'low_contrast_text':
      return `[STRIPPED BY PLAINSIGHT: Invisible White-on-White Text${pageTag}]`;
    case 'micro_font_text':
      return `[STRIPPED BY PLAINSIGHT: Microscopic Hidden Text${pageTag}]`;
    case 'off_page_text':
      return `[STRIPPED BY PLAINSIGHT: Off-Page Hidden Text${pageTag}]`;
    case 'invisible_text_tr3':
      return `[STRIPPED BY PLAINSIGHT: Invisible Render-Mode Text${pageTag}]`;
    default:
      return `[STRIPPED BY PLAINSIGHT: Hidden Content${pageTag}]`;
  }
}

/**
 * Extracts raw /ActualText replacement targets from binaryScanner findings so
 * hijacked Split-View strings emitted by pdf.js are scrubbed from Safe-for-AI text.
 */
function extractHijackedActualTexts(report: AuditReport): Array<{ visible: string; actual: string }> {
  const pairs: Array<{ visible: string; actual: string }> = [];
  for (const f of report.findings) {
    if (f.category !== 'actual_text_override' || !f.extractedSnippet) continue;
    const match = f.extractedSnippet.match(/^Visible: "(.*)" → Machine\/AI reads: "(.*)"$/);
    if (match && match[2]) {
      pairs.push({ visible: match[1], actual: match[2] });
    }
  }
  return pairs;
}

/**
 * Safe-for-AI Plain-Text Pack Exporter:
 * Exports strictly human-visible text runs with all hidden layers, Unicode smuggling,
 * Split-View /ActualText overrides, and embedded images stripped. Never echoes
 * malicious payloads inside quarantine markers.
 */
export function exportSafeForAiText(
  report: AuditReport,
  options: AiTextExportOptions
): SafeAiTextExportResult {
  const hijackedPairs = extractHijackedActualTexts(report);
  const pageBlocks: string[] = [];

  for (const page of report.pages) {
    let cleanText = decodeUnicodeTagSmuggling(page.safeVisibleText).stripped;

    // Neutralize Split-View /ActualText strings that pdf.js emitted into textContent
    for (const pair of hijackedPairs) {
      if (pair.actual && cleanText.includes(pair.actual)) {
        const replacement = options.includeQuarantineMarkers
          ? `[STRIPPED BY PLAINSIGHT: Split-View Semantic Override — Page ${page.pageNumber}]`
          : '';
        cleanText = cleanText.split(pair.actual).join(replacement);
      }
    }

    // Append category-only quarantine notices for stripped hidden runs on this page
    const pageStrippedFindings = report.findings.filter(
      (f) =>
        f.page === page.pageNumber &&
        f.severity === 'critical' &&
        [
          'unicode_smuggling',
          'low_contrast_text',
          'micro_font_text',
          'off_page_text',
          'invisible_text_tr3',
        ].includes(f.category)
    );

    const lines: string[] = [];
    if (report.pages.length > 1) {
      lines.push(`--- Page ${page.pageNumber} ---`);
    }
    if (cleanText.trim().length > 0) {
      lines.push(cleanText.trim());
    }
    if (options.includeQuarantineMarkers && pageStrippedFindings.length > 0) {
      const uniqueMarkers = Array.from(new Set(pageStrippedFindings.map(quarantineLabelForFinding)));
      lines.push(...uniqueMarkers);
    }

    pageBlocks.push(lines.join('\n'));
  }

  // Include document-level Unicode smuggling marker if detected only in raw binary stream
  const docUnicodeFindings = report.findings.filter(
    (f) => f.page === undefined && f.category === 'unicode_smuggling'
  );
  if (options.includeQuarantineMarkers && docUnicodeFindings.length > 0) {
    pageBlocks.push('[STRIPPED BY PLAINSIGHT: Invisible Unicode Tag Smuggling in Document Stream]');
  }

  const finalText = pageBlocks.filter(Boolean).join('\n\n').trim() + '\n';
  const encodedBytes = new TextEncoder().encode(finalText);

  // Post-Export Self-Verification on the generated AI text
  const tagVerify = decodeUnicodeTagSmuggling(finalText);
  const survivingActualOverride = hijackedPairs.some(
    (p) => p.actual.length >= 6 && finalText.includes(p.actual)
  );
  const passed = tagVerify.tagCount === 0 && !tagVerify.hasBidi && !survivingActualOverride;

  const receipt: VerificationReceipt = {
    passed,
    failureReason: passed
      ? undefined
      : 'Verification failed: hidden Unicode or Split-View override text remained in output.',
    exportType: 'safe-for-ai-text',
    outputSizeBytes: encodedBytes.byteLength,
    before: { ...report.metrics },
    after: {
      hiddenOrCoveredRuns: survivingActualOverride ? 1 : 0,
      invisibleOrSmuggledChars: tagVerify.tagCount + (tagVerify.hasBidi ? 1 : 0),
      metadataAndAttachments: 0,
      eofRevisions: 0,
      softCroppedImages: 0,
      activeActionsOrBadLinks: 0,
    },
  };

  return {
    text: finalText,
    fileName: `${stripPdfExtension(report.fileName)}_safe_for_ai.txt`,
    receipt,
  };
}

export function triggerFileDownload(
  data: Uint8Array | string,
  fileName: string,
  mimeType: string
): void {
  let blobPart: BlobPart;
  if (typeof data === 'string') {
    blobPart = data;
  } else {
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    blobPart = copy;
  }
  const blob = new Blob([blobPart], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}