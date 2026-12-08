\# PlainSight PDF — Bidirectional PDF Reality Firewall



\*\*See what your PDF is hiding before you share it or paste it into AI.\*\*



PlainSight PDF is a 100% client-side, deterministic browser security firewall that exposes and neutralizes the dangerous gap between what human eyes see on a PDF page and what recipients, scrapers, or AI assistants actually extract. Zero bytes leave your device—enforced at the browser security layer via a strict production Content Security Policy (`connect-src 'self' blob:`) and offline PWA precaching.



\---



\## Who It Protects \& Core Capabilities



1\. \*\*Outbound Privacy Protection ("I'm Sharing This PDF")\*\*

&#x20;  - \*\*Broken Redaction Detection (Pass 1 + Pass 2 Canvas Probing):\*\* Renders pages with `AnnotationMode.ENABLE\_FORMS` to catch live text still copyable beneath solid black rectangles, macOS Preview/Acrobat redaction annotations, and `████` block-character overlays.

&#x20;  - \*\*Semi-Transparent Highlighter Leak Detection:\*\* Flags 85%–95% opacity black highlighter redactions (common on mobile markup tools) where faint pixels survive plain rasterization, and burns solid `#000000` over confirmed boxes before flattening.

&#x20;  - \*\*Bland et al. (PETS 2023) Glyph-Width Protection:\*\* Warns when tight redaction boxes sit between flanking words and offers \*\*Anti-Glyph-Width Full-Line Padding\*\* to destroy right-hand pixel-gap anchors.

&#x20;  - \*\*Soft-Cropped Image Reveal:\*\* Tracks PDF clipping paths (`W`/`W\*`, including curves) against embedded `/XObject /Image` bounds to expose cropped-out photo borders still stored inside the file—complete with a visual red-tinted preview.

&#x20;  - \*\*Incremental `%%EOF` Revision Diffing:\*\* Safely skips benign `/Linearized` and `/Sig` tails, slices earlier snapshots, and diffs extracted text to reveal deleted draft sentences still recoverable from binary file history.



2\. \*\*Inbound AI \& Phishing Protection ("I Received This / Sending to AI")\*\*

&#x20;  - \*\*Split-View `/ActualText` Overrides (`arXiv:2606.15020`):\*\* Detects marked-content overrides where human eyes see `"PAID - $0.00 DUE"` while AI readers extract `"WIRE $9,500.00"`, while normalizing benign PDF/UA soft hyphens and ligatures to avoid false positives.

&#x20;  - \*\*Hidden Prompt-Injection Vectors:\*\* Flags white-on-white contrast collisions, micro-fonts (`< 1.0 pt`), off-page coordinates, invisible render mode `Tr = 3` (calmly distinguishing legitimate scanned OCR layers), and zero-pixel Unicode Tag Block (`U+E0000`–`U+E007F`) / BiDi (`U+202E`) smuggling.

&#x20;  - \*\*Active Actions \& Spoofed `/URI` Links:\*\* Detects `/JavaScript`, `/OpenAction`, `/AA`, `/Launch`, `/GoToR`, dangerous link schemes, punycode (`xn--`), and visible-URL vs. real-destination domain mismatches.



3\. \*\*Dual Purpose-Built Exports + Mandatory Post-Export Re-Verification Gate\*\*

&#x20;  - \*\*Safe-to-Share PDF:\*\* Sequentially flattens pages at 150 or 220 DPI JPEG, strips `/Info` metadata (`PDFDocument.create({ updateMetadata: false })`), removes soft-cropped borders and `%%EOF` history, and \*\*automatically re-parses the exported bytes\*\* to verify `0` live text layers, `0` metadata keys, and `1` `%%EOF` marker before unlocking download.

&#x20;  - \*\*Safe-for-AI Plain-Text Pack:\*\* Exports strictly human-visible text in clean reading order, replaces neutralized injections with safe category-only quarantine tags (never echoing the attack payload), and strips all images—neutralizing multimodal image-embedded prompt injections automatically.



\---



\## Running Locally \& Testing



```bash

npm install

npm run fixtures   # Regenerate the 4 synthetic demo PDFs

npm test           # Run the 12 deterministic Vitest checks

npm run build      # Copy local pdf.js assets, typecheck, and build with zero-egress CSP

npm run preview    # Serve production build locally (test with Wi-Fi off)

