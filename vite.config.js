import { defineConfig } from 'vite';

export default defineConfig({
  base: './', // Ensures relative asset paths work on all free hostings (Vercel, Netlify, GitHub Pages)
  server: {
    proxy: {
      '^/vieneu/(voices|speech)$': {
        target: 'http://127.0.0.1:8765',
        changeOrigin: true,
        rewrite: path => path.slice('/vieneu'.length),
        bypass(req) {
          // Only the local Vite page can use Aoi's loopback origin.
          if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host)
              || req.headers['sec-fetch-site'] !== 'same-origin') return false;
          req.headers.origin = 'http://127.0.0.1:8765';
        }
      }
    }
  },
  build: {
    outDir: 'dist',
    assetsDir: 'assets'
  }
});
