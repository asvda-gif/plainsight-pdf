import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

const ZERO_EGRESS_CSP = [
  "default-src 'self'",
  "connect-src 'self' blob:",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self' blob:",
  "img-src 'self' blob: data:",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'none'",
].join('; ');

function injectProductionCsp(): Plugin {
  return {
    name: 'inject-production-zero-egress-csp',
    apply: 'build',
    transformIndexHtml(html) {
      return html.replace(
        '<!-- __ZERO_EGRESS_CSP__ -->',
        `<meta http-equiv="Content-Security-Policy" content="${ZERO_EGRESS_CSP}" />`
      );
    },
  };
}

export default defineConfig({
  plugins: [
    react(),
    injectProductionCsp(),
    VitePWA({
      registerType: 'autoUpdate',
      injectRegister: 'auto',
      workbox: {
        globPatterns: ['**/*.{js,css,html,svg,png,mjs,pdf,pfb,wasm}'],
        maximumFileSizeToCacheInBytes: 12 * 1024 * 1024,
        runtimeCaching: [
          {
            urlPattern: ({ url }) => url.pathname.startsWith('/pdfjs/'),
            handler: 'CacheFirst',
            options: {
              cacheName: 'plainsight-pdfjs-assets',
            },
          },
        ],
      },
      manifest: {
        name: 'PlainSight PDF',
        short_name: 'PlainSight',
        description: 'Offline bidirectional PDF privacy & AI-safety reality firewall.',
        theme_color: '#f7f7f5',
        background_color: '#f7f7f5',
        display: 'standalone',
      },
    }),
  ],
  build: {
    assetsInlineLimit: 0,
    target: 'es2022',
  },
});