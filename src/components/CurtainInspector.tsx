import React, { useRef, useState } from 'react';
import { Eye, PenTool, Trash2 } from 'lucide-react';
import type { AuditFinding, BBox, PageAuditSummary } from '../types/audit';

interface CurtainInspectorProps {
  page: PageAuditSummary;
  totalPages: number;
  pageFindings: AuditFinding[];
  manualBoxes: BBox[];
  onChangePage: (pageNumber: number) => void;
  onAddManualBox: (pageNumber: number, box: BBox) => void;
  onClearManualBoxes: (pageNumber: number) => void;
}

export function CurtainInspector({
  page,
  totalPages,
  pageFindings,
  manualBoxes,
  onChangePage,
  onAddManualBox,
  onClearManualBoxes,
}: CurtainInspectorProps) {
  const [splitPct, setSplitPct] = useState(50);
  const [drawMode, setDrawMode] = useState(false);
  const [showRawText, setShowRawText] = useState(false);
  const [draftBox, setDraftBox] = useState<BBox | null>(null);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const draggingSlider = useRef(false);
  const dragOrigin = useRef<{ x: number; y: number } | null>(null);

  const getNormalizedPoint = (e: React.PointerEvent<HTMLDivElement>): { x: number; y: number } => {
    const rect = stageRef.current!.getBoundingClientRect();
    const x = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    const y = Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height));
    return { x, y };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!stageRef.current) return;
    stageRef.current.setPointerCapture(e.pointerId);
    const pt = getNormalizedPoint(e);

    if (drawMode) {
      dragOrigin.current = pt;
      setDraftBox({ x: pt.x, y: pt.y, width: 0, height: 0 });
    } else {
      draggingSlider.current = true;
      setSplitPct(Math.round(pt.x * 100));
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!stageRef.current) return;
    const pt = getNormalizedPoint(e);

    if (drawMode && dragOrigin.current) {
      const origin = dragOrigin.current;
      setDraftBox({
        x: Math.min(origin.x, pt.x),
        y: Math.min(origin.y, pt.y),
        width: Math.abs(pt.x - origin.x),
        height: Math.abs(pt.y - origin.y),
      });
    } else if (draggingSlider.current) {
      setSplitPct(Math.round(pt.x * 100));
    }
  };

  const handlePointerUp = () => {
    if (drawMode && draftBox) {
      if (draftBox.width > 0.015 && draftBox.height > 0.01) {
        onAddManualBox(page.pageNumber, draftBox);
      }
      setDraftBox(null);
      dragOrigin.current = null;
    }
    draggingSlider.current = false;
  };

  const findingsWithBox = pageFindings.filter((f) => Boolean(f.bbox));

  return (
    <section className="panel" aria-label="Visual X-Ray Inspector">
      <div className="panel-header">
        <h2>
          <Eye size={16} style={{ verticalAlign: '-2px', marginRight: 6 }} />
          Human Eyes vs. Machine Reality
        </h2>
        <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
          <button
            type="button"
            className={`btn btn-sm ${drawMode ? 'btn-primary' : ''}`}
            onClick={() => setDrawMode((v) => !v)}
            aria-pressed={drawMode}
          >
            <PenTool size={14} />
            {drawMode ? 'Drawing Redaction Box' : 'Draw Extra Redaction'}
          </button>
          {manualBoxes.length > 0 && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => onClearManualBoxes(page.pageNumber)}
            >
              <Trash2 size={14} />
              Clear ({manualBoxes.length})
            </button>
          )}
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setShowRawText((v) => !v)}
            aria-expanded={showRawText}
          >
            {showRawText ? 'Hide Extracted Text' : 'Peek Machine Text'}
          </button>
        </div>
      </div>

      {totalPages > 1 && (
        <div className="curtain-toolbar">
          <span style={{ fontSize: '0.84rem', color: 'var(--text-muted)' }}>
            Page {page.pageNumber} of {totalPages}
          </span>
          <div style={{ display: 'flex', gap: '0.4rem' }}>
            <button
              type="button"
              className="btn btn-sm"
              disabled={page.pageNumber <= 1}
              onClick={() => onChangePage(page.pageNumber - 1)}
            >
              Prev
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={page.pageNumber >= totalPages}
              onClick={() => onChangePage(page.pageNumber + 1)}
            >
              Next
            </button>
          </div>
        </div>
      )}

      <div
        ref={stageRef}
        className="curtain-stage"
        style={{ cursor: drawMode ? 'crosshair' : 'ew-resize' }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
      >
        {page.visualPreviewUrl ? (
          <img src={page.visualPreviewUrl} alt={`Visual preview of page ${page.pageNumber}`} />
        ) : (
          <div style={{ padding: '3rem', color: '#0f172a', textAlign: 'center' }}>
            Page preview unavailable in headless mode.
          </div>
        )}

        {/* Right Side of Curtain: Forensic X-Ray Layer */}
        <div
          className="curtain-xray-layer"
          style={{ clipPath: `inset(0 0 0 ${splitPct}%)` }}
          aria-hidden="true"
        >
          {findingsWithBox.map((f) => {
            const b = f.bbox!;
            const leftPct = (b.x / page.width) * 100;
            const topPct = (b.y / page.height) * 100;
            const wPct = (b.width / page.width) * 100;
            const hPct = (b.height / page.height) * 100;
            const label = f.extractedSnippet
              ? f.extractedSnippet.slice(0, 34)
              : f.title.slice(0, 30);

            return (
              <div
                key={f.id}
                className={`xray-box ${f.severity === 'warning' ? 'warning' : ''}`}
                style={{
                  left: `${leftPct}%`,
                  top: `${topPct}%`,
                  width: `${Math.max(wPct, 1.2)}%`,
                  height: `${Math.max(hPct, 1.4)}%`,
                }}
              >
                <span className="xray-tag">{label}</span>
              </div>
            );
          })}
        </div>

        {/* User-Drawn Manual Redaction Boxes */}
        {manualBoxes.map((box, idx) => (
          <div
            key={idx}
            className="manual-box"
            style={{
              left: `${box.x * 100}%`,
              top: `${box.y * 100}%`,
              width: `${box.width * 100}%`,
              height: `${box.height * 100}%`,
            }}
          />
        ))}
        {draftBox && (
          <div
            className="manual-box"
            style={{
              left: `${draftBox.x * 100}%`,
              top: `${draftBox.y * 100}%`,
              width: `${draftBox.width * 100}%`,
              height: `${draftBox.height * 100}%`,
            }}
          />
        )}

        {/* Curtain Labels & Handle */}
        <div className="curtain-labels">
          <span className="curtain-chip">Human Eyes</span>
          <span className="curtain-chip" style={{ background: 'rgba(185, 28, 28, 0.92)' }}>
            Machine / X-Ray ({findingsWithBox.length} pinned)
          </span>
        </div>

        {!drawMode && (
          <>
            <div className="curtain-divider" style={{ left: `${splitPct}%` }} />
            <div className="curtain-handle" style={{ left: `${splitPct}%` }}>
              ↔
            </div>
          </>
        )}
      </div>

      {/* Keyboard-Accessible Curtain Slider */}
      <div className="slider-control">
        <label htmlFor="curtain-range">X-Ray Curtain</label>
        <input
          id="curtain-range"
          type="range"
          min={0}
          max={100}
          value={splitPct}
          onChange={(e) => setSplitPct(Number(e.target.value))}
          aria-label="Slide between Human Eyes view and Machine Reality X-Ray overlay"
        />
        <span>{100 - splitPct}% X-Ray</span>
      </div>

      {drawMode && (
        <p style={{ margin: '0.5rem 0 0', fontSize: '0.8rem', color: 'var(--accent)' }}>
          Drag directly across the page to add extra solid #000000 redaction boxes for your Safe-to-Share export.
        </p>
      )}

      {showRawText && (
        <div>
          <p className="section-label" style={{ marginTop: '0.9rem', marginBottom: '0.35rem' }}>
            Raw Text Copy-Paste &amp; AI Readers Extract (Page {page.pageNumber})
          </p>
          <div className="machine-text-box">
            {page.rawMachineText || '(No text layer found on this page — image-only scan)'}
          </div>
        </div>
      )}
    </section>
  );
}