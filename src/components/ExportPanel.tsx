import { useState, type ReactNode } from 'react';
import {
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import {
  exportSafeForAiText,
  exportSafeToSharePdf,
  triggerFileDownload,
  type SafeAiTextExportResult,
  type SafeShareExportResult,
} from '../exporters/exportPipeline';
import type { AuditReport, BBox, UserIntent, VerificationReceipt } from '../types/audit';

interface ExportPanelProps {
  sourceBytes: Uint8Array;
  password?: string;
  report: AuditReport;
  intent: UserIntent;
  manualRedactions: Record<number, BBox[]>;
}

function formatKb(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(2)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function ExportPanel({
  sourceBytes,
  password,
  report,
  intent,
  manualRedactions,
}: ExportPanelProps) {
  const [dpi, setDpi] = useState<150 | 220>(150);
  const [antiGlyphWidth, setAntiGlyphWidth] = useState(true);
  const [includeMarkers, setIncludeMarkers] = useState(true);
  const [showSecondary, setShowSecondary] = useState(false);

  const [busyMessage, setBusyMessage] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [shareResult, setShareResult] = useState<SafeShareExportResult | null>(null);
  const [aiResult, setAiResult] = useState<SafeAiTextExportResult | null>(null);
  const [copied, setCopied] = useState(false);

  const handleGenerateSharePdf = async () => {
    setExportError(null);
    setBusyMessage('Rasterizing pages locally...');
    try {
      const res = await exportSafeToSharePdf(
        sourceBytes,
        report,
        {
          dpi,
          jpegQuality: 0.91,
          antiGlyphWidthFullLine: antiGlyphWidth,
          manualRedactions,
        },
        {
          password,
          onProgress: (cur, tot, stage) => {
            setBusyMessage(
              stage === 'rasterizing'
                ? `Flattening page ${cur} of ${tot}...`
                : 'Re-parsing exported PDF to verify 0 hidden layers...'
            );
          },
        }
      );
      setShareResult(res);
    } catch (err) {
      setExportError(err instanceof Error ? err.message : 'Failed to build sanitized PDF.');
    } finally {
      setBusyMessage(null);
    }
  };

  const handleGenerateAiText = () => {
    setExportError(null);
    const res = exportSafeForAiText(report, { includeQuarantineMarkers: includeMarkers });
    setAiResult(res);
    setCopied(false);
  };

  const handleCopyAiText = async () => {
    if (!aiResult || !aiResult.receipt.passed) return;
    try {
      await navigator.clipboard.writeText(aiResult.text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setExportError('Clipboard access blocked by browser—use Download .txt instead.');
    }
  };

  const renderReceipt = (
    receipt: VerificationReceipt,
    onDownload: () => void,
    extraAction?: ReactNode
  ) => (
    <div
      className={`receipt-card ${receipt.passed ? '' : 'failed'}`}
      role="status"
      aria-live="polite"
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', fontWeight: 700 }}>
        {receipt.passed ? (
          <>
            <ShieldCheck size={18} color="var(--ok)" />
            <span>
              Re-Verification Passed — Output Verified Clean ({formatKb(receipt.outputSizeBytes)})
            </span>
          </>
        ) : (
          <>
            <ShieldAlert size={18} color="var(--danger)" />
            <span>Download Locked — Re-Verification Failed</span>
          </>
        )}
      </div>
      {receipt.failureReason && (
        <p style={{ margin: '0.4rem 0 0', fontSize: '0.82rem', color: 'var(--danger)' }}>
          {receipt.failureReason}
        </p>
      )}
      <table className="receipt-table">
        <thead>
          <tr>
            <th>Security Check</th>
            <th>Before</th>
            <th>After</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>Hidden / Covered Text Runs</td>
            <td>{receipt.before.hiddenOrCoveredRuns}</td>
            <td>
              <strong>{receipt.after.hiddenOrCoveredRuns}</strong>
            </td>
          </tr>
          <tr>
            <td>Invisible / Smuggled Chars</td>
            <td>{receipt.before.invisibleOrSmuggledChars}</td>
            <td>
              <strong>{receipt.after.invisibleOrSmuggledChars}</strong>
            </td>
          </tr>
          <tr>
            <td>Metadata Keys &amp; Attachments</td>
            <td>{receipt.before.metadataAndAttachments}</td>
            <td>
              <strong>{receipt.after.metadataAndAttachments}</strong>
            </td>
          </tr>
          <tr>
            <td>Incremental %%EOF Revisions</td>
            <td>{receipt.before.eofRevisions}</td>
            <td>
              <strong>{receipt.after.eofRevisions}</strong>
            </td>
          </tr>
          <tr>
            <td>Soft-Cropped Image Leaks</td>
            <td>{receipt.before.softCroppedImages}</td>
            <td>
              <strong>{receipt.after.softCroppedImages}</strong>
            </td>
          </tr>
        </tbody>
      </table>
      <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.8rem', flexWrap: 'wrap' }}>
        <button
          type="button"
          className="btn btn-primary"
          disabled={!receipt.passed}
          onClick={onDownload}
        >
          <Download size={15} />
          {receipt.exportType === 'safe-to-share-pdf'
            ? 'Download Verified Clean PDF'
            : 'Download Safe-for-AI .txt'}
        </button>
        {extraAction}
      </div>
    </div>
  );

  const shareBlock = (
    <div
      style={{
        padding: '0.9rem',
        borderRadius: 'var(--radius-sm)',
        background: 'var(--surface)',
        border: '1px solid var(--border)',
      }}
    >
      <h3 style={{ margin: '0 0 0.25rem', fontSize: '0.94rem' }}>
        Safe-to-Share PDF (Outbound Privacy)
      </h3>
      <p style={{ margin: '0 0 0.65rem', fontSize: '0.82rem', color: 'var(--text-muted)' }}>
        Burns solid black over broken redactions, flattens pages to clean images, strips metadata,
        soft-cropped borders &amp; draft history, then re-parses the output to prove 0 leaks
        survive.
      </p>

      {report.hasDigitalSignature && (
        <p style={{ margin: '0 0 0.65rem', fontSize: '0.8rem', color: 'var(--warn)', fontWeight: 500 }}>
          Note: Digitally signed PDF — exporting a sanitized copy will invalidate its signature.
        </p>
      )}

      <div className="option-row">
        <label htmlFor="export-dpi">Export Resolution</label>
        <select
          id="export-dpi"
          className="text-input"
          style={{ flex: '0 0 auto', minWidth: 165 }}
          value={dpi}
          onChange={(e) => setDpi(Number(e.target.value) as 150 | 220)}
        >
          <option value={150}>150 DPI (Fast Sharing)</option>
          <option value={220}>220 DPI (Crisp Print)</option>
        </select>
      </div>

      <label className="checkbox-label" style={{ marginBottom: '0.75rem' }}>
        <input
          type="checkbox"
          checked={antiGlyphWidth}
          onChange={(e) => setAntiGlyphWidth(e.target.checked)}
        />
        <span>
          <strong>Anti-Glyph-Width Full-Line Padding</strong> (extends flagged redaction boxes to
          right margin so word-gap width cannot leak short numbers/names)
        </span>
      </label>

      <button
        type="button"
        className="btn btn-primary"
        disabled={Boolean(busyMessage)}
        onClick={() => void handleGenerateSharePdf()}
      >
        <ShieldCheck size={16} />
        {busyMessage || 'Build & Verify Safe-to-Share PDF'}
      </button>

      {shareResult &&
        renderReceipt(shareResult.receipt, () =>
          triggerFileDownload(shareResult.bytes, shareResult.fileName, 'application/pdf')
        )}
    </div>
  );

  const aiBlock = (
    <div
      style={{
        padding: '0.9rem',
        borderRadius: 'var(--radius-sm)',
        background: 'var(--surface)',
        border: '1px solid var(--border)',
      }}
    >
      <h3 style={{ margin: '0 0 0.25rem', fontSize: '0.94rem' }}>
        Safe-for-AI Plain-Text Pack (Inbound AI &amp; Accessibility)
      </h3>
      <p style={{ margin: '0 0 0.65rem', fontSize: '0.82rem', color: 'var(--text-muted)' }}>
        Extracts strictly human-visible text while stripping hidden white-on-white prompts, Unicode
        Tags, Split-View overrides, and all embedded images (blocking image-based prompt injections
        too).
      </p>

      <label className="checkbox-label" style={{ marginBottom: '0.75rem' }}>
        <input
          type="checkbox"
          checked={includeMarkers}
          onChange={(e) => setIncludeMarkers(e.target.checked)}
        />
        <span>
          Insert safe quarantine placeholders (e.g. <code>[STRIPPED BY PLAINSIGHT: ...]</code>{' '}
          without echoing malicious payloads)
        </span>
      </label>

      <button type="button" className="btn btn-primary" onClick={handleGenerateAiText}>
        <ShieldCheck size={16} />
        Build &amp; Verify Safe-for-AI Text
      </button>

      {aiResult && (
        <>
          <div className="machine-text-box" style={{ marginTop: '0.7rem' }}>
            {aiResult.text}
          </div>
          {renderReceipt(
            aiResult.receipt,
            () => triggerFileDownload(aiResult.text, aiResult.fileName, 'text/plain;charset=utf-8'),
            <button
              type="button"
              className="btn"
              disabled={!aiResult.receipt.passed}
              onClick={() => void handleCopyAiText()}
            >
              {copied ? <Check size={15} /> : <Copy size={15} />}
              {copied ? 'Copied Safe Text!' : 'Copy Safe Text'}
            </button>
          )}
        </>
      )}
    </div>
  );

  return (
    <section
      className="panel"
      aria-label="Verified Sanitization Exports"
      style={{ marginTop: '1.1rem' }}
    >
      <div className="panel-header">
        <h2>Verified Sanitized Export</h2>
      </div>

      {exportError && (
        <div className="notice-card danger" style={{ marginBottom: '0.8rem' }}>
          {exportError}
        </div>
      )}

      <div className="export-stack">
        {intent === 'share' ? shareBlock : aiBlock}

        <button
          type="button"
          className="btn btn-sm"
          onClick={() => setShowSecondary((v) => !v)}
          aria-expanded={showSecondary}
          style={{ alignSelf: 'flex-start' }}
        >
          {showSecondary ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          {showSecondary
            ? 'Hide secondary export option'
            : intent === 'share'
              ? 'More export options: Safe-for-AI Plain-Text Pack'
              : 'More export options: Safe-to-Share Flattened PDF'}
        </button>

        {showSecondary && (intent === 'share' ? aiBlock : shareBlock)}
      </div>
    </section>
  );
}