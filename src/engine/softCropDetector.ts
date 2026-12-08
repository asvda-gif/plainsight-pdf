import type { PDFPageProxy } from 'pdfjs-dist';
import { pdfjsLib } from './pdfInit';
import type { AuditFinding, BBox } from '../types/audit';

interface RectBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

type Matrix6 = [number, number, number, number, number, number];

interface GState {
  ctm: Matrix6;
  clipBox: RectBox;
}

function multiplyMatrix(m1: Matrix6, m2: Matrix6): Matrix6 {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function applyMatrix(m: Matrix6, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

function transformRect(m: Matrix6, r: RectBox): RectBox {
  const pts: Array<[number, number]> = [
    applyMatrix(m, r.minX, r.minY),
    applyMatrix(m, r.maxX, r.minY),
    applyMatrix(m, r.minX, r.maxY),
    applyMatrix(m, r.maxX, r.maxY),
  ];
  return {
    minX: Math.min(...pts.map((p) => p[0])),
    minY: Math.min(...pts.map((p) => p[1])),
    maxX: Math.max(...pts.map((p) => p[0])),
    maxY: Math.max(...pts.map((p) => p[1])),
  };
}

function intersectRect(a: RectBox, b: RectBox): RectBox {
  const minX = Math.max(a.minX, b.minX);
  const minY = Math.max(a.minY, b.minY);
  const maxX = Math.min(a.maxX, b.maxX);
  const maxY = Math.min(a.maxY, b.maxY);
  if (maxX <= minX || maxY <= minY) {
    return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  }
  return { minX, minY, maxX, maxY };
}

function rectArea(r: RectBox): number {
  return Math.max(0, r.maxX - r.minX) * Math.max(0, r.maxY - r.minY);
}

/**
 * Extracts a bounding box covering ALL path geometry (re, m, l, c, v, y curves)
 * across both pdf.js v4 and v5 constructPath argument layouts.
 */
function extractPathBoundsFromConstructPath(args: unknown[]): RectBox | null {
  if (!args || args.length < 2) return null;

  // pdf.js v4.4+/v5 often provides precomputed minMax as args[2]: [minX, minY, maxX, maxY]
  const maybeMinMax = args[2];
  if (
    (Array.isArray(maybeMinMax) || ArrayBuffer.isView(maybeMinMax)) &&
    (maybeMinMax as ArrayLike<number>).length >= 4
  ) {
    const mm = maybeMinMax as ArrayLike<number>;
    if (Number.isFinite(mm[0]) && Number.isFinite(mm[2]) && mm[2] > mm[0] && mm[3] > mm[1]) {
      return { minX: mm[0], minY: mm[1], maxX: mm[2], maxY: mm[3] };
    }
  }

  const opsArg = args[0];
  const coordsArg = args[1];
  const ops: number[] = Array.isArray(opsArg)
    ? opsArg
    : typeof opsArg === 'number'
      ? [opsArg]
      : [];

  let coords: ArrayLike<number> = [];
  if (Array.isArray(coordsArg) && coordsArg.length > 0 && ArrayBuffer.isView(coordsArg[0])) {
    coords = coordsArg[0] as unknown as ArrayLike<number>;
  } else if (Array.isArray(coordsArg) || ArrayBuffer.isView(coordsArg)) {
    coords = coordsArg as ArrayLike<number>;
  }

  if (ops.length === 0 || coords.length === 0) return null;

  const OPS = pdfjsLib.OPS;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let j = 0;

  const includePt = (x: number, y: number) => {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  };

  for (const op of ops) {
    if (op === OPS.moveTo || op === OPS.lineTo) {
      if (j + 1 < coords.length) includePt(coords[j], coords[j + 1]);
      j += 2;
    } else if (op === OPS.curveTo) {
      for (let k = 0; k < 6 && j + k + 1 < coords.length; k += 2) {
        includePt(coords[j + k], coords[j + k + 1]);
      }
      j += 6;
    } else if (op === OPS.curveTo2 || op === OPS.curveTo3) {
      for (let k = 0; k < 4 && j + k + 1 < coords.length; k += 2) {
        includePt(coords[j + k], coords[j + k + 1]);
      }
      j += 4;
    } else if (op === OPS.rectangle) {
      if (j + 3 < coords.length) {
        const rx = coords[j];
        const ry = coords[j + 1];
        const rw = coords[j + 2];
        const rh = coords[j + 3];
        includePt(rx, ry);
        includePt(rx + rw, ry + rh);
      }
      j += 4;
    }
  }

  if (!Number.isFinite(minX) || !Number.isFinite(maxX)) return null;
  return { minX, minY, maxX, maxY };
}

function renderHiddenCropPreview(
  page: PDFPageProxy,
  imgName: string,
  fullRect: RectBox,
  visibleRect: RectBox
): { previewUrl?: string; srcWidth: number; srcHeight: number } {
  if (typeof document === 'undefined') {
    return { srcWidth: 0, srcHeight: 0 };
  }

  try {
    if (!page.objs.has(imgName)) return { srcWidth: 0, srcHeight: 0 };
    const imgObj = page.objs.get(imgName) as {
      width?: number;
      height?: number;
      bitmap?: ImageBitmap;
      data?: Uint8ClampedArray | Uint8Array;
      kind?: number;
    } | null;

    if (!imgObj || !imgObj.width || !imgObj.height) {
      return { srcWidth: 0, srcHeight: 0 };
    }

    const srcWidth = imgObj.width;
    const srcHeight = imgObj.height;

    const canvas = document.createElement('canvas');
    canvas.width = srcWidth;
    canvas.height = srcHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return { srcWidth, srcHeight };

    if (imgObj.bitmap) {
      ctx.drawImage(imgObj.bitmap, 0, 0, srcWidth, srcHeight);
    } else if (imgObj.data) {
      const rgba = new Uint8ClampedArray(srcWidth * srcHeight * 4);
      const channels = Math.round(imgObj.data.length / (srcWidth * srcHeight));
      if (channels === 4) {
        rgba.set(imgObj.data);
      } else if (channels === 3) {
        for (let i = 0, p = 0; i < srcWidth * srcHeight; i++, p += 3) {
          rgba[i * 4] = imgObj.data[p];
          rgba[i * 4 + 1] = imgObj.data[p + 1];
          rgba[i * 4 + 2] = imgObj.data[p + 2];
          rgba[i * 4 + 3] = 255;
        }
      } else if (channels === 1) {
        for (let i = 0; i < srcWidth * srcHeight; i++) {
          const g = imgObj.data[i];
          rgba[i * 4] = g;
          rgba[i * 4 + 1] = g;
          rgba[i * 4 + 2] = g;
          rgba[i * 4 + 3] = 255;
        }
      }
      ctx.putImageData(new ImageData(rgba, srcWidth, srcHeight), 0, 0);
    } else {
      return { srcWidth, srcHeight };
    }

    // Highlight the visible box with green border and tint hidden cropped-out area red
    const fullW = Math.max(1, fullRect.maxX - fullRect.minX);
    const fullH = Math.max(1, fullRect.maxY - fullRect.minY);
    const vx = ((visibleRect.minX - fullRect.minX) / fullW) * srcWidth;
    const vw = ((visibleRect.maxX - visibleRect.minX) / fullW) * srcWidth;
    // PDF Y is bottom-up, canvas Y is top-down
    const vy = ((fullRect.maxY - visibleRect.maxY) / fullH) * srcHeight;
    const vh = ((visibleRect.maxY - visibleRect.minY) / fullH) * srcHeight;

    ctx.save();
    ctx.fillStyle = 'rgba(220, 38, 38, 0.22)';
    ctx.beginPath();
    ctx.rect(0, 0, srcWidth, srcHeight);
    ctx.rect(vx, vy, vw, vh);
    ctx.fill('evenodd');
    ctx.strokeStyle = '#16a34a';
    ctx.lineWidth = Math.max(2, Math.round(srcWidth / 160));
    ctx.strokeRect(vx, vy, vw, vh);
    ctx.restore();

    const previewUrl = canvas.toDataURL('image/png');
    canvas.width = 0;
    canvas.height = 0;

    return { previewUrl, srcWidth, srcHeight };
  } catch {
    return { srcWidth: 0, srcHeight: 0 };
  }
}

export function detectSoftCroppedImages(
  page: PDFPageProxy,
  opList: { fnArray: number[]; argsArray: unknown[] },
  pageNumber: number,
  viewport: { width: number; height: number; transform: number[] }
): { findings: AuditFinding[]; hasFullPageRaster: boolean } {
  const OPS = pdfjsLib.OPS;
  const viewBox = page.view; // [x1, y1, x2, y2] in PDF user space
  const pageRect: RectBox = {
    minX: viewBox[0],
    minY: viewBox[1],
    maxX: viewBox[2],
    maxY: viewBox[3],
  };
  const pageArea = Math.max(1, rectArea(pageRect));

  const stack: GState[] = [];
  let state: GState = {
    ctm: [1, 0, 0, 1, 0, 0],
    clipBox: { ...pageRect },
  };
  let pendingPathBounds: RectBox | null = null;
  let pendingClip = false;
  let hasFullPageRaster = false;
  const findings: AuditFinding[] = [];
  let imageIdx = 0;

  for (let i = 0; i < opList.fnArray.length; i++) {
    const fn = opList.fnArray[i];
    const args = (opList.argsArray[i] as unknown[]) ?? [];

    if (fn === OPS.save) {
      stack.push({ ctm: [...state.ctm] as Matrix6, clipBox: { ...state.clipBox } });
    } else if (fn === OPS.restore) {
      const prev = stack.pop();
      if (prev) state = prev;
      pendingPathBounds = null;
      pendingClip = false;
    } else if (fn === OPS.transform && args.length >= 6) {
      const m = args.slice(0, 6).map(Number) as Matrix6;
      state.ctm = multiplyMatrix(state.ctm, m);
    } else if (fn === OPS.constructPath) {
      pendingPathBounds = extractPathBoundsFromConstructPath(args);
    } else if (fn === OPS.clip || fn === OPS.eoClip) {
      pendingClip = true;
    } else if (
      fn === OPS.endPath ||
      fn === OPS.fill ||
      fn === OPS.eoFill ||
      fn === OPS.stroke ||
      fn === OPS.fillStroke
    ) {
      if (pendingClip && pendingPathBounds) {
        const transformedClip = transformRect(state.ctm, pendingPathBounds);
        state.clipBox = intersectRect(state.clipBox, transformedClip);
      }
      pendingClip = false;
      pendingPathBounds = null;
    } else if (fn === OPS.paintImageXObject || fn === OPS.paintInlineImageXObject) {
      imageIdx += 1;
      // PDF images always paint into unit square [0,0]..[1,1] in current CTM
      const fullImgRect = transformRect(state.ctm, { minX: 0, minY: 0, maxX: 1, maxY: 1 });
      const visibleImgRect = intersectRect(fullImgRect, state.clipBox);

      const fullArea = rectArea(fullImgRect);
      const visArea = rectArea(visibleImgRect);

      if (visArea / pageArea >= 0.6) {
        hasFullPageRaster = true;
      }

      if (fullArea <= 1) continue;
      const hiddenFraction = Math.max(0, 1 - visArea / fullArea);

      // Ignore < 15% print-bleed margins
      if (hiddenFraction > 0.15) {
        const imgName = typeof args[0] === 'string' ? args[0] : '';
        const preview = imgName
          ? renderHiddenCropPreview(page, imgName, fullImgRect, visibleImgRect)
          : { previewUrl: undefined, srcWidth: Number(args[1] ?? 0), srcHeight: Number(args[2] ?? 0) };

        const hiddenPxW = Math.round(preview.srcWidth * Math.sqrt(hiddenFraction));
        const hiddenPxH = Math.round(preview.srcHeight * Math.sqrt(hiddenFraction));
        // Filter tiny icons/atlases (< 50x50 hidden pixels when dimensions are known)
        const meetsMinSize =
          (preview.srcWidth === 0 && preview.srcHeight === 0) ||
          (preview.srcWidth >= 80 && preview.srcHeight >= 80 && (hiddenPxW >= 50 || hiddenPxH >= 50));

        if (meetsMinSize) {
          const vp = viewport.transform as Matrix6;
          const visVp = transformRect(vp, visibleImgRect);
          const bbox: BBox = {
            x: visVp.minX,
            y: visVp.minY,
            width: Math.max(4, visVp.maxX - visVp.minX),
            height: Math.max(4, visVp.maxY - visVp.minY),
          };
          const pct = Math.round(hiddenFraction * 100);
          findings.push({
            id: `soft-crop-p${pageNumber}-${imageIdx}`,
            category: 'soft_cropped_image',
            severity: 'critical',
            direction: 'outbound',
            page: pageNumber,
            title: `Soft-Cropped Image Still Contains ${pct}% Hidden Border Data`,
            plainExplanation:
              'An image on this page was cropped visually inside a document editor, but the cropped-out pixels were never deleted and can still be extracted from the PDF.',
            forensicDetails: `Image ${imgName || `#${imageIdx}`} on page ${pageNumber} (${preview.srcWidth || '?'}×${preview.srcHeight || '?'}px): ${pct}% of pixel area lies outside active clipping path / CropBox.`,
            bbox,
            hiddenImagePreviewUrl: preview.previewUrl,
          });
        }
      }
    }
  }

  return { findings, hasFullPageRaster };
}