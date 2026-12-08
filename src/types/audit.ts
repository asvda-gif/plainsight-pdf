export type UserIntent = 'share' | 'ai';

export type FindingSeverity = 'critical' | 'warning' | 'info';

export type FindingDirection = 'outbound' | 'inbound' | 'both';

export type FindingCategory =
  | 'broken_redaction_occluded'
  | 'broken_redaction_translucent'
  | 'broken_redaction_block_chars'
  | 'glyph_width_risk'
  | 'incremental_revision_leak'
  | 'soft_cropped_image'
  | 'metadata_or_attachment'
  | 'actual_text_override'
  | 'invisible_text_tr3'
  | 'ocr_layer_notice'
  | 'low_contrast_text'
  | 'micro_font_text'
  | 'off_page_text'
  | 'unicode_smuggling'
  | 'spoofed_uri_link'
  | 'active_pdf_action'
  | 'digital_signature_notice';

export interface BBox {
  /** Canvas/viewport pixel coordinates (origin top-left) */
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface AuditFinding {
  id: string;
  category: FindingCategory;
  severity: FindingSeverity;
  direction: FindingDirection;
  page?: number; // 1-based page number; undefined for document-level findings
  /** Plain-English headline for non-technical users */
  title: string;
  /** Plain-English explanation of the real-world harm */
  plainExplanation: string;
  /** Technical forensic details tucked behind the "Forensic Details" toggle */
  forensicDetails: string;
  /** Redacted or raw hidden string exposed by the finding (never echoed into AI export) */
  extractedSnippet?: string;
  /** Optional bounding box in viewport coordinates for X-Ray overlay & solid #000000 burn-in */
  bbox?: BBox;
  /** Whether Safe-to-Share should paint solid #000000 over bbox before rasterizing */
  requiresSolidBurnIn?: boolean;
  /** Optional base64 data URL preview of hidden cropped-out image region */
  hiddenImagePreviewUrl?: string;
}

export interface PageAuditSummary {
  pageNumber: number;
  width: number;
  height: number;
  /** Rendered human-visible page preview (JPEG data URL) */
  visualPreviewUrl: string;
  /** Plain human-visible extracted text (after stripping hidden/malicious runs) */
  safeVisibleText: string;
  /** Raw machine-extracted text (what copy-paste / naive LLM parsers see) */
  rawMachineText: string;
  /** Flags whether a full-page raster image sits behind text (scanned OCR heuristic) */
  hasFullPageRaster: boolean;
}

export interface RevisionDiffEntry {
  revisionIndex: number;
  byteOffset: number;
  deletedSnippets: string[];
}

export interface AuditReport {
  fileName: string;
  fileSizeBytes: number;
  totalPages: number;
  scannedPages: number;
  wasPageCapped: boolean;
  isLinearized: boolean;
  hasDigitalSignature: boolean;
  eofMarkerCount: number;
  metadataKeys: Record<string, string>;
  attachmentNames: string[];
  revisionDiffs: RevisionDiffEntry[];
  findings: AuditFinding[];
  pages: PageAuditSummary[];
  /** Metrics used to compute Before -> After Verification Receipt */
  metrics: {
    hiddenOrCoveredRuns: number;
    invisibleOrSmuggledChars: number;
    metadataAndAttachments: number;
    eofRevisions: number;
    softCroppedImages: number;
    activeActionsOrBadLinks: number;
  };
  scanDurationMs: number;
}

export interface VerificationReceipt {
  passed: boolean;
  failureReason?: string;
  exportType: 'safe-to-share-pdf' | 'safe-for-ai-text';
  outputSizeBytes: number;
  before: AuditReport['metrics'];
  after: AuditReport['metrics'];
}

export interface ShareExportOptions {
  dpi: 150 | 220;
  jpegQuality: number; // default 0.91
  /** Bland et al. (PETS 2023) mitigation: extends flagged redaction bars to right margin */
  antiGlyphWidthFullLine: boolean;
  /** Additional user-drawn redaction boxes keyed by 1-based page number (normalized 0..1) */
  manualRedactions?: Record<number, BBox[]>;
}

export interface AiTextExportOptions {
  includeQuarantineMarkers: boolean;
}