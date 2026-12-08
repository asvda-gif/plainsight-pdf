import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  FileText,
  Info,
  Layers,
  Lock,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Upload,
  WifiOff,
} from 'lucide-react';
import {
  auditPdfDocument,
  InvalidPdfFileError,
  PdfPasswordRequiredError,
} from './engine/auditEngine';
import { fetchSampleFixtureBytes, SAMPLE_FIXTURES, type SampleFixtureMeta } from './engine/fixtures';
import { prewarmPdfWorker } from './engine/pdfInit';
import { CurtainInspector } from './components/CurtainInspector';
import { ExportPanel } from './components/ExportPanel';
import { TrustDrawer } from './components/TrustDrawer';
import type { AuditFinding, AuditReport, BBox, UserIntent } from './types/audit';

export function App() {
  const [workerReady, setWorkerReady] = useState(false);
  const [intent, setIntent] = useState<UserIntent>('share');
  const [trustOpen, setTrustOpen] = useState(false);
  const [dragging, setDragging] = useState(false);

  const [sourceBytes, setSourceBytes] = useState<Uint8Array | null>(null);
  const [sourceFileName, setSourceFileName] = useState<string>('');
  const [unlockedPassword, setUnlockedPassword] = useState<string | undefined>(undefined);

  const [scanningStatus, setScanningStatus] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [passwordPrompt, setPasswordPrompt] = useState<{
    bytes: Uint8Array;
    fileName: string;
    incorrect: boolean;
  } | null>(null);
  const [passwordInput, setPasswordInput] = useState('');

  const [report, setReport] = useState<AuditReport | null>(null);
  const [activePage, setActivePage] = useState(1);
  const [showForensics, setShowForensics] = useState(false);
  const [manualRedactions, setManualRedactions] = useState<Record<number, BBox[]>>({});

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    void prewarmPdfWorker().then(setWorkerReady);
  }, []);

  const runScan = async (bytes: Uint8Array, fileName: string, password?: string) => {
    setErrorMsg(null);
    setPasswordPrompt(null);
    setReport(null);
    setManualRedactions({});
    setActivePage(1);
    setScanningStatus(`Scanning ${fileName}...`);

    try {
      const result = await auditPdfDocument(bytes, fileName, {
        password,
        onProgress: (cur, tot) => {
          setScanningStatus(`Inspecting page ${cur} of ${tot} locally...`);
        },
      });
      setSourceBytes(bytes);
      setSourceFileName(fileName);
      setUnlockedPassword(password);
      setReport(result);
    } catch (err) {
      if (err instanceof PdfPasswordRequiredError) {
        setPasswordPrompt({ bytes, fileName, incorrect: err.incorrectPassword });
        setPasswordInput('');
      } else if (err instanceof InvalidPdfFileError) {
        setErrorMsg(err.message);
      } else {
        setErrorMsg(err instanceof Error ? err.message : 'Unexpected error while reading PDF.');
      }
    } finally {
      setScanningStatus(null);
    }
  };

  const handleFileSelected = async (file: File) => {
    if (!file) return;
    if (file.size > 50 * 1024 * 1024) {
      setErrorMsg('File exceeds 50 MB browser safety limit. Please choose a smaller PDF.');
      return;
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    await runScan(bytes, file.name);
  };

  const handleFixtureClick = async (fixture: SampleFixtureMeta) => {
    setIntent(fixture.recommendedIntent);
    setErrorMsg(null);
    setScanningStatus(`Loading sample "${fixture.title}"...`);
    try {
      const bytes = await fetchSampleFixtureBytes(fixture);
      await runScan(bytes, fixture.fileName);
    } catch (err) {
      setScanningStatus(null);
      setErrorMsg(err instanceof Error ? err.message : 'Could not load sample PDF.');
    }
  };

  const handlePasswordSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!passwordPrompt) return;
    void runScan(passwordPrompt.bytes, passwordPrompt.fileName, passwordInput);
  };

  const resetToHome = () => {
    setReport(null);
    setSourceBytes(null);
    setSourceFileName('');
    setUnlockedPassword(undefined);
    setPasswordPrompt(null);
    setErrorMsg(null);
    setManualRedactions({});
  };

  const sortedFindings = useMemo(() => {
    if (!report) return [];
    const sevWeight: Record<AuditFinding['severity'], number> = { critical: 0, warning: 1, info: 2 };
    const preferredDir = intent === 'share' ? 'outbound' : 'inbound';

    return [...report.findings].sort((a, b) => {
      if (sevWeight[a.severity] !== sevWeight[b.severity]) {
        return sevWeight[a.severity] - sevWeight[b.severity];
      }
      const aMatch = a.direction === preferredDir || a.direction === 'both' ? 0 : 1;
      const bMatch = b.direction === preferredDir || b.direction === 'both' ? 0 : 1;
      return aMatch - bMatch;
    });
  }, [report, intent]);

  const criticalCount = sortedFindings.filter((f) => f.severity === 'critical').length;
  const warningCount = sortedFindings.filter((f) => f.severity === 'warning').length;

  const currentPageSummary = report?.pages.find((p) => p.pageNumber === activePage) ?? report?.pages[0];
  const currentPageFindings = sortedFindings.filter((f) => f.page === activePage);

  return (
    <div>
      <header className="topbar">
        <button type="button" className="brand" onClick={resetToHome}>
          <span className="brand-icon" aria-hidden="true">
            <Shield size={19} />
          </span>
          <span>
            <span className="brand-title">PlainSight PDF</span>
            <span className="brand-sub">Bidirectional PDF Reality Firewall</span>
          </span>
        </button>

        <div className="topbar-right">
          <span className="pill-badge" title="Strict zero-egress CSP; nothing leaves your device">
            <WifiOff size={13} />
            {workerReady ? '0 Bytes Uploaded • Works Offline' : 'Warming Local Engine...'}
          </span>
          {report && (
            <button type="button" className="btn btn-sm" onClick={resetToHome}>
              Scan Another PDF
            </button>
          )}
          <button type="button" className="btn btn-sm" onClick={() => setTrustOpen(true)}>
            <Info size={14} />
            Trust &amp; Limitations
          </button>
        </div>
      </header>

      <main className="container">
        <div className="sr-only" aria-live="polite">
          {scanningStatus ||
            (report
              ? `Scan complete for ${report.fileName}. ${criticalCount} critical issues and ${warningCount} warnings found.`
              : '')}
        </div>

        {/* Password Prompt for Encrypted PDFs */}
        {passwordPrompt && (
          <div className="notice-card warn" role="alert">
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontWeight: 700 }}>
              <Lock size={17} color="var(--warn)" />
              <span>Password-Protected PDF: {passwordPrompt.fileName}</span>
            </div>
            <p style={{ margin: '0.35rem 0 0', fontSize: '0.86rem' }}>
              {passwordPrompt.incorrect
                ? 'That password did not unlock the file. Please try again.'
                : 'Enter the PDF password to inspect it locally. Your password never leaves this browser.'}
            </p>
            <form className="password-form" onSubmit={handlePasswordSubmit}>
              <input
                type="password"
                className="text-input"
                placeholder="Enter PDF password"
                value={passwordInput}
                onChange={(e) => setPasswordInput(e.target.value)}
                autoFocus
                aria-label="PDF Password"
              />
              <button type="submit" className="btn btn-primary">
                Unlock Locally
              </button>
              <button type="button" className="btn" onClick={() => setPasswordPrompt(null)}>
                Cancel
              </button>
            </form>
          </div>
        )}

        {/* Error Card */}
        {errorMsg && (
          <div className="notice-card danger" role="alert">
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontWeight: 700 }}>
              <AlertTriangle size={17} color="var(--danger)" />
              <span>Could Not Inspect File</span>
            </div>
            <p style={{ margin: '0.35rem 0 0', fontSize: '0.88rem' }}>{errorMsg}</p>
          </div>
        )}

        {/* Scanning Progress */}
        {scanningStatus && (
          <div className="notice-card" role="status" aria-live="polite">
            <strong>{scanningStatus}</strong>
          </div>
        )}

        {/* LANDING VIEW */}
        {!report && !scanningStatus && (
          <>
            <section className="hero">
              <h1>See what your PDF is hiding before you share it or paste it into AI.</h1>
              <p>
                Catches copyable text under black boxes, cropped-out photo borders, deleted draft history,
                invisible AI prompt injections, and Split-View overrides—100% offline in your browser.
              </p>

              <div className="intent-switcher" role="group" aria-label="Choose your goal">
                <button
                  type="button"
                  className={`intent-btn ${intent === 'share' ? 'active' : ''}`}
                  aria-pressed={intent === 'share'}
                  onClick={() => setIntent('share')}
                >
                  I&apos;m Sharing This PDF
                </button>
                <button
                  type="button"
                  className={`intent-btn ${intent === 'ai' ? 'active' : ''}`}
                  aria-pressed={intent === 'ai'}
                  onClick={() => setIntent('ai')}
                >
                  I Received This / Sending to AI
                </button>
              </div>
            </section>

            {/* File Dropzone */}
            <div
              className={`dropzone ${dragging ? 'dragging' : ''}`}
              role="button"
              tabIndex={0}
              aria-label="Upload a PDF file to inspect locally"
              onClick={() => fileInputRef.current?.click()}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  fileInputRef.current?.click();
                }
              }}
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragging(false);
                const file = e.dataTransfer.files?.[0];
                if (file) void handleFileSelected(file);
              }}
            >
              <Upload size={32} color="var(--accent)" />
              <h2>Drop any PDF here or click to choose a file</h2>
              <p>Runs completely offline on your device • Supports password-protected PDFs • Up to 50 MB</p>
              <input
                ref={fileInputRef}
                type="file"
                accept=".pdf,application/pdf"
                className="sr-only"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void handleFileSelected(file);
                  e.target.value = '';
                }}
              />
            </div>

            {/* 4 One-Click Synthetic Demo Scenarios */}
            <section aria-label="One-click synthetic sample scenarios">
              <p className="section-label">Or Try 4 Instant Synthetic Demo Scenarios (Zero Personal Data)</p>
              <div className="fixtures-grid">
                {SAMPLE_FIXTURES.map((fixture) => {
                  const badgeClass =
                    fixture.expectedBadge === 'Clean Control' ? 'badge-ok' : 'badge-danger';
                  return (
                    <button
                      key={fixture.id}
                      type="button"
                      className="fixture-card"
                      onClick={() => void handleFixtureClick(fixture)}
                    >
                      <span className={`fixture-badge ${badgeClass}`}>{fixture.expectedBadge}</span>
                      <span className="fixture-title">{fixture.title}</span>
                      <span className="fixture-persona">{fixture.persona}</span>
                      <span className="fixture-teaser">{fixture.teaser}</span>
                    </button>
                  );
                })}
              </div>
            </section>
          </>
        )}

        {/* VERDICT WORKSPACE */}
        {report && sourceBytes && currentPageSummary && (
          <>
            {/* Plain-English Verdict Banner */}
            <section
              className={`verdict-banner ${
                criticalCount > 0 ? 'critical' : warningCount > 0 ? 'warning' : 'clean'
              }`}
              aria-label="Audit verdict summary"
            >
              <div>
                <h1 className="verdict-title">
                  {criticalCount > 0 ? (
                    <>
                      <ShieldAlert size={22} color="var(--danger)" />
                      <span>
                        {criticalCount} Hidden Safety {criticalCount === 1 ? 'Issue' : 'Issues'} Found in{' '}
                        {report.fileName}
                      </span>
                    </>
                  ) : warningCount > 0 ? (
                    <>
                      <AlertTriangle size={22} color="var(--warn)" />
                      <span>
                        {warningCount} Caution {warningCount === 1 ? 'Item' : 'Items'} to Review in{' '}
                        {report.fileName}
                      </span>
                    </>
                  ) : (
                    <>
                      <ShieldCheck size={22} color="var(--ok)" />
                      <span>No Hidden Layers or Traps Detected in {report.fileName}</span>
                    </>
                  )}
                </h1>
                <p className="verdict-meta">
                  Scanned {report.scannedPages} of {report.totalPages}{' '}
                  {report.totalPages === 1 ? 'page' : 'pages'} in {report.scanDurationMs} ms locally •{' '}
                  {report.eofMarkerCount} EOF {report.eofMarkerCount === 1 ? 'marker' : 'markers'}
                  {report.wasPageCapped ? ' • Deep scan capped at first 20 pages for browser speed' : ''}
                </p>
              </div>

              <div className="intent-switcher" role="group" aria-label="Switch active goal">
                <button
                  type="button"
                  className={`intent-btn ${intent === 'share' ? 'active' : ''}`}
                  onClick={() => setIntent('share')}
                >
                  Sharing Outbound
                </button>
                <button
                  type="button"
                  className={`intent-btn ${intent === 'ai' ? 'active' : ''}`}
                  onClick={() => setIntent('ai')}
                >
                  Using With AI
                </button>
              </div>
            </section>

            <div className="workspace-grid">
              {/* Left Column: Visual X-Ray Curtain Slider + Export Pipeline */}
              <div>
                <CurtainInspector
                  page={currentPageSummary}
                  totalPages={report.scannedPages}
                  pageFindings={currentPageFindings}
                  manualBoxes={manualRedactions[activePage] ?? []}
                  onChangePage={setActivePage}
                  onAddManualBox={(p, box) =>
                    setManualRedactions((prev) => ({
                      ...prev,
                      [p]: [...(prev[p] ?? []), box],
                    }))
                  }
                  onClearManualBoxes={(p) =>
                    setManualRedactions((prev) => ({ ...prev, [p]: [] }))
                  }
                />

                <ExportPanel
                  sourceBytes={sourceBytes}
                  password={unlockedPassword}
                  report={report}
                  intent={intent}
                  manualRedactions={manualRedactions}
                />
              </div>

              {/* Right Column: Two-Layer Plain-English + Forensic Findings */}
              <section className="panel" aria-label="Audit findings list">
                <div className="panel-header">
                  <h2>
                    <Layers size={16} style={{ verticalAlign: '-2px', marginRight: 6 }} />
                    Findings ({sortedFindings.length})
                  </h2>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => setShowForensics((v) => !v)}
                    aria-expanded={showForensics}
                  >
                    {showForensics ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                    {showForensics ? 'Hide Forensic Details' : 'Show Forensic Details'}
                  </button>
                </div>

                {sortedFindings.length === 0 ? (
                  <div className="notice-card ok" style={{ margin: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', fontWeight: 700 }}>
                      <ShieldCheck size={17} color="var(--ok)" />
                      <span>Looks Clean Under Static &amp; Visual Checks</span>
                    </div>
                    <p style={{ margin: '0.4rem 0 0', fontSize: '0.85rem' }}>
                      No covered live text, white-on-white prompts, Unicode tag smuggling, soft-cropped borders,
                      hidden draft revisions, or spoofed links were detected. You can still draw manual redactions
                      on the left or export a clean copy.
                    </p>
                  </div>
                ) : (
                  <div className="findings-list">
                    {sortedFindings.map((f) => {
                      const sevBadge =
                        f.severity === 'critical'
                          ? { cls: 'badge-danger', label: 'Critical' }
                          : f.severity === 'warning'
                            ? { cls: 'badge-warn', label: 'Warning' }
                            : { cls: 'badge-info', label: 'Info' };

                      return (
                        <article key={f.id} className={`finding-card ${f.severity}`}>
                          <div className="finding-head">
                            <span className={`fixture-badge ${sevBadge.cls}`}>{sevBadge.label}</span>
                            <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                              {f.page ? `Page ${f.page}` : 'Document Level'} •{' '}
                              {f.direction === 'outbound'
                                ? 'Privacy Leak'
                                : f.direction === 'inbound'
                                  ? 'Inbound / AI Risk'
                                  : 'General'}
                            </span>
                          </div>
                          <h3 className="finding-title">{f.title}</h3>
                          <p className="finding-plain">{f.plainExplanation}</p>

                          {f.extractedSnippet && (
                            <div className="snippet-box">
                              <FileText size={12} style={{ verticalAlign: '-1px', marginRight: 5 }} />
                              {f.extractedSnippet}
                            </div>
                          )}

                          {f.hiddenImagePreviewUrl && (
                            <div className="soft-crop-preview">
                              <img
                                src={f.hiddenImagePreviewUrl}
                                alt="Uncropped hidden border pixels recovered from embedded PDF image"
                              />
                              <div className="soft-crop-caption">
                                Green box = visible crop on page • Red tint = cropped-out private pixels still stored inside the PDF
                              </div>
                            </div>
                          )}

                          {showForensics && (
                            <div className="forensic-box">
                              <strong>Forensic:</strong> {f.forensicDetails}
                            </div>
                          )}
                        </article>
                      );
                    })}
                  </div>
                )}

                {sourceFileName && showForensics && Object.keys(report.metadataKeys).length > 0 && (
                  <div className="forensic-box" style={{ marginTop: '0.85rem' }}>
                    <strong>Raw Metadata Keys ({Object.keys(report.metadataKeys).length}):</strong>
                    <pre style={{ margin: '0.35rem 0 0', whiteSpace: 'pre-wrap' }}>
                      {JSON.stringify(report.metadataKeys, null, 2)}
                    </pre>
                  </div>
                )}
              </section>
            </div>
          </>
        )}
      </main>

      <TrustDrawer open={trustOpen} onClose={() => setTrustOpen(false)} />
    </div>
  );
}