import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const pdfjsRoot = path.join(root, 'node_modules', 'pdfjs-dist');
const outDir = path.join(root, 'public', 'pdfjs');

fs.mkdirSync(outDir, { recursive: true });

// 1. Copy worker (supports .min.mjs or fallback .mjs)
const workerCandidates = [
  path.join(pdfjsRoot, 'build', 'pdf.worker.min.mjs'),
  path.join(pdfjsRoot, 'build', 'pdf.worker.mjs'),
];
const workerSrc = workerCandidates.find((p) => fs.existsSync(p));
if (!workerSrc) {
  throw new Error('Could not find pdf.worker.mjs inside node_modules/pdfjs-dist/build');
}
fs.copyFileSync(workerSrc, path.join(outDir, 'pdf.worker.min.mjs'));

// 2. Copy CMaps and standard fonts for 100% offline rendering
for (const folder of ['cmaps', 'standard_fonts']) {
  const src = path.join(pdfjsRoot, folder);
  const dest = path.join(outDir, folder);
  if (fs.existsSync(src)) {
    fs.cpSync(src, dest, { recursive: true, force: true });
  }
}

console.log('[PlainSight] Copied local pdf.js worker, cmaps, and standard_fonts to public/pdfjs/');