import { X, Shield, WifiOff } from 'lucide-react';

interface TrustDrawerProps {
  open: boolean;
  onClose: () => void;
}

export function TrustDrawer({ open, onClose }: TrustDrawerProps) {
  if (!open) return null;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="trust-modal-title"
      onClick={onClose}
    >
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="panel-header" style={{ marginBottom: '0.5rem' }}>
          <h2 id="trust-modal-title" style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <Shield size={19} color="var(--accent)" />
            Trust, Threat Model &amp; Honest Limitations
          </h2>
          <button type="button" className="btn btn-sm" onClick={onClose} aria-label="Close dialog">
            <X size={15} />
            Close
          </button>
        </div>

        <div className="pill-badge" style={{ marginBottom: '0.75rem' }}>
          <WifiOff size={13} />
          Zero External Egress • Production CSP: connect-src &apos;self&apos; blob:
        </div>

        <h3>What PlainSight PDF Verifies Deterministically</h3>
        <ul>
          <li><strong>Zero Cloud Uploads:</strong> All parsing, canvas occlusion probing, soft-crop inspection, and export verification run 100% locally in your browser with bundled pdf.js assets and offline PWA precaching.</li>
          <li><strong>Outbound Privacy Leaks:</strong> Live text hidden under opaque or semi-transparent black boxes (Pass 1 extremal contrast + Pass 2 operator-stripped occlusion diff), block-character overlays, Bland et al. glyph-width anchor risks, soft-cropped embedded image borders, metadata/attachments, and deleted text in incremental <code>%%EOF</code> history.</li>
          <li><strong>Inbound AI &amp; Link Traps:</strong> White-on-white text, micro-fonts (&lt;1 pt), off-page text, <code>Tr=3</code> invisible text (distinguishing normal scanned OCR layers), PDF/UA-normalized <code>/ActualText</code> Split-View overrides, Unicode Tag (<code>U+E0000–U+E007F</code>) / BiDi smuggling, active PDF actions, and deceptive <code>/URI</code> domain mismatches.</li>
          <li><strong>Mandatory Self-Verification Gate:</strong> Every Safe-to-Share PDF is automatically re-parsed before download unlocks to verify 0 surviving text layers, 0 metadata keys, and 1 <code>%%EOF</code> marker.</li>
        </ul>

        <h3>Honest Limitations (What Remains Out of Scope in v1)</h3>
        <ul>
          <li><strong>Custom-Font Visual Glyph Spoofing:</strong> A malicious PDF using custom-drawn glyph outlines whose shapes contradict standard Unicode mappings requires visual OCR cross-checking (planned for v2) rather than static stream checks alone.</li>
          <li><strong>Image-Embedded Prompt Injections &amp; Steganography:</strong> Static text/stream audits cannot read instructions painted directly inside raster photographs. Use <strong>Safe-for-AI Plain-Text Pack</strong> to strip all images completely before pasting into multimodal AI tools.</li>
          <li><strong>Destructive Flattening Tradeoffs:</strong> Safe-to-Share PDF removes selectable text/screen-reader tag trees and invalidates cryptographic digital signatures (<code>/Sig</code>). Keep the original file whenever legal signature proof is required.</li>
          <li><strong>Performance Cap:</strong> Automatic deep scanning caps at 20 pages to protect browser memory; larger documents show a clear notice.</li>
        </ul>

        <h3>Research References, Credits &amp; Build Disclosure</h3>
        <ul>
          <li><strong>Research:</strong> Liu &amp; Ming, <em>What Users See Is Not What Models Read: Split-View PDFs in Document-to-LLM Supply Chains</em> (arXiv:2606.15020); Bland, Iyer &amp; Levchenko, <em>Story Beyond the Eye: Glyph Positions Break PDF Text Redaction</em> (PETS 2023).</li>
          <li><strong>Libraries &amp; Prior-Art Acknowledgment:</strong> Built with React, TypeScript, Vite, Mozilla <code>pdf.js</code>, <code>pdf-lib</code>, and <code>lucide-react</code>. Prior single-purpose tools in this ecosystem include Dangerzone, UniteApps, and RedactionResearch.</li>
          <li><strong>Build Window &amp; Data:</strong> Built December 8–9, 2026 under the official SafeSpace Hacks Devpost schedule (closing Dec 9, 2026 PST / Dec 10 BST). All four bundled sample PDFs contain 100% synthetic test data.</li>
        </ul>
      </div>
    </div>
  );
}
