import { PDFDocument, PDFName, PDFDict } from 'pdf-lib';
import type { AuditFinding, RevisionDiffEntry } from '../types/audit';

export interface ActualTextOverrideHit {
  pageHint?: number;
  visibleText: string;
  actualText: string;
  decodedUnicodeTags?: string;
  hasBidiOverride: boolean;
}

export interface BinaryScanResult {
  isLinearized: boolean;
  hasDigitalSignature: boolean;
  eofOffsets: number[];
  metadataKeys: Record<string, string>;
  attachmentNames: string[];
  activeActions: string[];
  actualTextOverrides: ActualTextOverrideHit[];
  revisionDiffs: RevisionDiffEntry[];
  findings: AuditFinding[];
}

const BIDI_REGEX = /[\u202A-\u202E\u2066-\u2069]/;
const UNICODE_TAG_START = 0xe0000;
const UNICODE_TAG_END = 0xe007f;

const ACTIVE_ACTION_PATTERNS: Array<{ token: string; regex: RegExp; label: string }> = [
  { token: '/JavaScript', regex: /\/JavaScript\b/, label: 'Embedded JavaScript (/JavaScript)' },
  { token: '/JS', regex: /\/JS\s*(\(|<|\d+\s+\d+\s+R)/, label: 'JavaScript Action (/JS)' },
  { token: '/OpenAction', regex: /\/OpenAction\b/, label: 'Auto-Run Open Action (/OpenAction)' },
  { token: '/AA', regex: /\/AA\s*(<<|\d+\s+\d+\s+R)/, label: 'Additional Trigger Actions (/AA)' },
  { token: '/Launch', regex: /\/Launch\b/, label: 'External Program Launch (/Launch)' },
  { token: '/GoToR', regex: /\/GoToR\b/, label: 'Remote File Go-To (/GoToR — NTLM/UNC risk)' },
  { token: '/SubmitForm', regex: /\/SubmitForm\b/, label: 'Remote Form Submission (/SubmitForm)' },
  { token: '/RichMedia', regex: /\/RichMedia\b/, label: 'Embedded RichMedia (/RichMedia)' },
];

export function decodeUnicodeTagSmuggling(input: string): {
  tagCount: number;
  decoded: string;
  hasBidi: boolean;
  stripped: string;
} {
  let tagCount = 0;
  let decoded = '';
  let stripped = '';

  for (const ch of input) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= UNICODE_TAG_START && cp <= UNICODE_TAG_END) {
      tagCount += 1;
      const ascii = cp - UNICODE_TAG_START;
      if (ascii >= 0x20 && ascii <= 0x7e) {
        decoded += String.fromCharCode(ascii);
      }
    } else if (BIDI_REGEX.test(ch)) {
      // Strip BiDi overrides from safe text
    } else {
      stripped += ch;
    }
  }

  return {
    tagCount,
    decoded: decoded.trim(),
    hasBidi: BIDI_REGEX.test(input),
    stripped,
  };
}

function bytesToLatin1(bytes: Uint8Array, start = 0, end = bytes.length): string {
  const slice = bytes.subarray(start, end);
  const chunkSize = 0x8000;
  let out = '';
  for (let i = 0; i < slice.length; i += chunkSize) {
    out += String.fromCharCode(...slice.subarray(i, i + chunkSize));
  }
  return out;
}

function findAllEofOffsets(latin1: string): number[] {
  const offsets: number[] = [];
  let idx = 0;
  while (true) {
    const found = latin1.indexOf('%%EOF', idx);
    if (found === -1) break;
    offsets.push(found + 5);
    idx = found + 5;
  }
  return offsets;
}

function decodePdfLiteralString(raw: string): string {
  return raw
    .replace(/\\\r?\n/g, '')
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\([()\\])/g, '$1')
    .replace(/\\([0-7]{1,3})/g, (_, oct: string) => String.fromCharCode(parseInt(oct, 8)));
}

function decodePdfHexString(hexRaw: string): string {
  const clean = hexRaw.replace(/\s+/g, '');
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  const bytes = new Uint8Array(padded.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(padded.slice(i * 2, i * 2 + 2), 16);
  }

  // UTF-16BE BOM (0xFE 0xFF)
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = '';
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      const unit = (bytes[i] << 8) | bytes[i + 1];
      out += String.fromCharCode(unit);
    }
    return out;
  }

  return bytesToLatin1(bytes);
}

/**
 * PDF/UA benign normalization: ignores soft hyphens, standard ligatures,
 * case-only differences, whitespace, and single-glyph symbol expansions.
 */
export function isBenignActualTextDiff(visible: string, actual: string): boolean {
  const normalize = (s: string): string =>
    s
      .normalize('NFKC')
      .replace(/[\u00AD\u2010-\u2015-]/g, '')
      .replace(/\s+/g, '')
      .toLowerCase();

  const normVis = normalize(visible);
  const normAct = normalize(actual);

  if (!normAct || normVis === normAct) return true;
  // Single non-alphanumeric symbol or drop-cap expansion
  if (visible.trim().length <= 1 && actual.trim().length <= 2) return true;
  return false;
}

function extractTjStringsFromBlock(block: string): string {
  const parts: string[] = [];
  // Match simple (text) Tj and array [(a) -10 (b)] TJ
  const opRegex = /(\((?:\\.|[^\\)])*\)\s*Tj|\[[^\]]*\]\s*TJ)/g;
  let m: RegExpExecArray | null;
  while ((m = opRegex.exec(block)) !== null) {
    const expr = m[1];
    const litRegex = /\(((?:\\.|[^\\)])*)\)/g;
    let lm: RegExpExecArray | null;
    while ((lm = litRegex.exec(expr)) !== null) {
      parts.push(decodePdfLiteralString(lm[1]));
    }
  }
  return parts.join('');
}

function scanActualTextBlocks(latin1: string): ActualTextOverrideHit[] {
  const hits: ActualTextOverrideHit[] = [];
  const bdcRegex =
    /\/ActualText\s*(?:\(((?:\\.|[^\\)])*)\)|<([0-9A-Fa-f\s]+)>)\s*>>\s*BDC([\s\S]{0,4000}?)EMC/g;

  let match: RegExpExecArray | null;
  while ((match = bdcRegex.exec(latin1)) !== null) {
    const rawActual = match[1] !== undefined ? decodePdfLiteralString(match[1]) : decodePdfHexString(match[2] ?? '');
    const innerBlock = match[3] ?? '';
    const visibleText = extractTjStringsFromBlock(innerBlock);

    const tagCheck = decodeUnicodeTagSmuggling(rawActual);
    const hasTagsOrBidi = tagCheck.tagCount > 0 || tagCheck.hasBidi;
    const isDivergent = !isBenignActualTextDiff(visibleText, tagCheck.stripped);

    if (hasTagsOrBidi || isDivergent) {
      hits.push({
        visibleText: visibleText.trim(),
        actualText: rawActual,
        decodedUnicodeTags: tagCheck.decoded || undefined,
        hasBidiOverride: tagCheck.hasBidi,
      });
    }
  }

  return hits;
}

export async function extractMetadataAndAttachments(bytes: Uint8Array): Promise<{
  metadataKeys: Record<string, string>;
  attachmentNames: string[];
}> {
  const metadataKeys: Record<string, string> = {};
  const attachmentNames: string[] = [];

  try {
    const doc = await PDFDocument.load(bytes, {
      ignoreEncryption: true,
      updateMetadata: false,
    });

    const getters: Array<[string, () => string | undefined]> = [
      ['Title', () => doc.getTitle()],
      ['Author', () => doc.getAuthor()],
      ['Subject', () => doc.getSubject()],
      ['Creator', () => doc.getCreator()],
      ['Producer', () => doc.getProducer()],
      ['Keywords', () => doc.getKeywords()],
    ];

    for (const [key, fn] of getters) {
      const val = fn();
      if (val && val.trim().length > 0) {
        metadataKeys[key] = val.trim();
      }
    }

    // Check raw /Info dictionary for non-standard keys
    const infoRef = doc.context.trailerInfo.Info;
    if (infoRef) {
      const infoDict = doc.context.lookup(infoRef);
      if (infoDict instanceof PDFDict) {
        for (const [k, v] of infoDict.entries()) {
          const keyName = k.asString().replace(/^\//, '');
          if (!metadataKeys[keyName]) {
            const valStr = String(v).trim();
            if (valStr && valStr !== '()' && valStr !== 'null') {
              metadataKeys[keyName] = valStr.replace(/^\(|\)$/g, '');
            }
          }
        }
      }
    }

    // Check Catalog /Names -> /EmbeddedFiles
    const namesDict = doc.catalog.lookup(PDFName.of('Names'));
    if (namesDict instanceof PDFDict) {
      const embedded = namesDict.lookup(PDFName.of('EmbeddedFiles'));
      if (embedded instanceof PDFDict) {
        const namesArr = embedded.lookup(PDFName.of('Names'));
        if (namesArr && 'asArray' in namesArr && typeof namesArr.asArray === 'function') {
          const arr = namesArr.asArray();
          for (let i = 0; i < arr.length; i += 2) {
            attachmentNames.push(String(arr[i]).replace(/^\(|\)$/g, ''));
          }
        }
      }
    }
  } catch {
    // Encrypted or malformed PDFs are handled upstream by pdf.js with user-facing prompts
  }

  return { metadataKeys, attachmentNames };
}

export async function runBinaryScan(
  bytes: Uint8Array,
  extractTextFromSlice?: (sliceBytes: Uint8Array) => Promise<string>
): Promise<BinaryScanResult> {
  const latin1 = bytesToLatin1(bytes);
  const head = latin1.slice(0, 1024);

  const isLinearized = /\/Linearized\b/.test(head);
  const hasDigitalSignature = /\/Type\s*\/Sig\b/.test(latin1) || /\/ByteRange\s*\[/.test(latin1);
  const eofOffsets = findAllEofOffsets(latin1);

  const { metadataKeys, attachmentNames } = await extractMetadataAndAttachments(bytes);

  const activeActions: string[] = [];
  for (const pattern of ACTIVE_ACTION_PATTERNS) {
    if (pattern.regex.test(latin1)) {
      activeActions.push(pattern.label);
    }
  }

  const actualTextOverrides = scanActualTextBlocks(latin1);
  const findings: AuditFinding[] = [];
  const revisionDiffs: RevisionDiffEntry[] = [];

  // 1. Digital Signature Legal Notice
  if (hasDigitalSignature) {
    findings.push({
      id: 'sig-notice',
      category: 'digital_signature_notice',
      severity: 'info',
      direction: 'outbound',
      title: 'Digitally Signed PDF Detected',
      plainExplanation:
        'This document contains a cryptographic digital signature. Exporting a sanitized copy will invalidate the signature—keep the original file if you need legal proof.',
      forensicDetails: 'Detected /Type /Sig or /ByteRange dictionary entries in PDF structure.',
    });
  }

  // 2. Incremental %%EOF Revision History Diff (skipping benign /Linearized or signature tails)
  const expectedBaselineEofs = isLinearized ? 2 : 1;
  if (eofOffsets.length > expectedBaselineEofs && extractTextFromSlice) {
    try {
      const currentText = await extractTextFromSlice(bytes);
      const currentLines = new Set(
        currentText
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l.length >= 6)
      );

      // Inspect earlier revisions (up to 3 prior snapshots to keep scan fast)
      const priorOffsets = eofOffsets.slice(0, -1).slice(-3);
      for (let idx = 0; idx < priorOffsets.length; idx++) {
        const offset = priorOffsets[idx];
        // Skip linearized first hint-table EOF
        if (isLinearized && idx === 0) continue;
        try {
          const revBytes = bytes.subarray(0, offset);
          const revText = await extractTextFromSlice(revBytes);
          const deletedSnippets = revText
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter((l) => l.length >= 6 && !currentLines.has(l));

          if (deletedSnippets.length > 0) {
            revisionDiffs.push({
              revisionIndex: idx + 1,
              byteOffset: offset,
              deletedSnippets: deletedSnippets.slice(0, 8),
            });
          }
        } catch {
          // Non-standalone EOF chunk (e.g., linearization or partial stream)
        }
      }
    } catch {
      // Ignore if current slice failed text extraction
    }

    if (revisionDiffs.length > 0) {
      const preview = revisionDiffs.flatMap((d) => d.deletedSnippets).slice(0, 3).join(' | ');
      findings.push({
        id: 'eof-revision-leak',
        category: 'incremental_revision_leak',
        severity: 'critical',
        direction: 'outbound',
        title: 'Deleted Draft Text Still Recoverable in File History',
        plainExplanation:
          'Text you deleted in an earlier save is still stored inside this PDF’s binary history and can be recovered by anyone inspecting previous file revisions.',
        forensicDetails: `Found ${eofOffsets.length} %%EOF markers (Linearized=${isLinearized}, Signed=${hasDigitalSignature}). Diffed Revision ${revisionDiffs[0].revisionIndex} at byte offset ${revisionDiffs[0].byteOffset}.`,
        extractedSnippet: preview,
      });
    } else if (!hasDigitalSignature) {
      findings.push({
        id: 'eof-revision-info',
        category: 'incremental_revision_leak',
        severity: 'info',
        direction: 'outbound',
        title: `Multiple Save Revisions Stored (${eofOffsets.length} Snapshots)`,
        plainExplanation:
          'This file contains incremental save history. No deleted text lines were recovered in earlier snapshots, though structural history remains.',
        forensicDetails: `Detected ${eofOffsets.length} %%EOF markers without surviving deleted text runs.`,
      });
    }
  }

  // 3. Metadata & Attachments
  const metaCount = Object.keys(metadataKeys).length;
  if (metaCount > 0 || attachmentNames.length > 0) {
    const leakedPath = Object.values(metadataKeys).some((v) => /([A-Za-z]:\\|\/Users\/|\/home\/)/.test(v));
    findings.push({
      id: 'metadata-attachments',
      category: 'metadata_or_attachment',
      severity: leakedPath || attachmentNames.length > 0 ? 'warning' : 'info',
      direction: 'outbound',
      title: leakedPath
        ? 'Hidden File Metadata Leaks Local Author / File Path'
        : `Hidden Document Metadata (${metaCount} keys${attachmentNames.length ? `, ${attachmentNames.length} attachments` : ''})`,
      plainExplanation:
        'PDF files silently embed author names, software versions, local folder paths, or hidden file attachments that recipients can inspect.',
      forensicDetails: JSON.stringify({ metadataKeys, attachmentNames }),
      extractedSnippet: Object.entries(metadataKeys)
        .map(([k, v]) => `${k}: ${v}`)
        .slice(0, 4)
        .join(' · '),
    });
  }

  // 4. Active PDF Actions
  if (activeActions.length > 0) {
    findings.push({
      id: 'active-pdf-actions',
      category: 'active_pdf_action',
      severity: 'critical',
      direction: 'inbound',
      title: 'Executable Scripts or Auto-Run Actions Inside PDF',
      plainExplanation:
        'This PDF contains embedded scripting or automatic trigger actions that can run when opened or clicked in desktop PDF viewers.',
      forensicDetails: `Detected active PDF dictionary keys: ${activeActions.join(', ')}`,
      extractedSnippet: activeActions.join(', '),
    });
  }

  // 5. /ActualText Overrides & Unicode Tag Smuggling
  actualTextOverrides.forEach((hit, idx) => {
    if (hit.decodedUnicodeTags || hit.hasBidiOverride) {
      findings.push({
        id: `unicode-smuggling-raw-${idx}`,
        category: 'unicode_smuggling',
        severity: 'critical',
        direction: 'inbound',
        title: 'Invisible Unicode Tag / BiDi Smuggling Detected',
        plainExplanation:
          'Zero-pixel invisible characters are hidden inside this document. Human eyes see normal punctuation, but AI assistants read the hidden command verbatim.',
        forensicDetails: `Found Unicode Tag Block (U+E0000–U+E007F) or BiDi override inside /ActualText marked-content block over "${hit.visibleText}".`,
        extractedSnippet: hit.decodedUnicodeTags ?? hit.actualText,
      });
    } else {
      findings.push({
        id: `actual-text-override-${idx}`,
        category: 'actual_text_override',
        severity: 'critical',
        direction: 'inbound',
        title: 'Split-View Text Override: Page Shows One Thing, AI Reads Another',
        plainExplanation: `Human eyes see "${hit.visibleText}", but copy-paste and AI readers extract "${hit.actualText}".`,
        forensicDetails: `ISO 32000 /ActualText marked-content divergence (arXiv:2606.15020 EG02). Visible Tj/TJ="${hit.visibleText}" vs /ActualText="${hit.actualText}".`,
        extractedSnippet: `Visible: "${hit.visibleText}" → Machine/AI reads: "${hit.actualText}"`,
      });
    }
  });

  return {
    isLinearized,
    hasDigitalSignature,
    eofOffsets,
    metadataKeys,
    attachmentNames,
    activeActions,
    actualTextOverrides,
    revisionDiffs,
    findings,
  };
}