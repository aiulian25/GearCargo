import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'
import { pwaManifest } from './pwaManifest.js'

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.js',
      registerType: 'prompt',
      // Vite adds public assets separately from Workbox's build scan below.
      // Keep Apple launch images available for the matching device on demand.
      includeAssets: ['favicon.ico', 'logo.png', 'icons/*.png', '!icons/splash-*.png'],
      manifest: pwaManifest,
      injectManifest: {
        globPatterns: ['**/*.{js,css,html,ico,png,svg,woff2}'],
        // UX-01: PWA manifest screenshots are fetched on-demand by the browser's
        // install UI, never by the app at runtime — keep them OUT of the SW
        // precache so they don't bloat the offline bundle.
        globIgnores: ['**/screenshots/**', 'icons/splash-*.png'],
      }
    })
  ],
  server: {
    port: 3000,
    proxy: {
      '/api': {
        target: 'http://localhost:5000',
        changeOrigin: true
      }
    }
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks: {
          vendor: ['react', 'react-dom', 'react-router-dom'],
          charts: ['recharts']
        }
      }
    }
  },
  // Vitest config (T2). jsdom so @testing-library/react works for future
  // component tests; the current suites are pure-function unit tests. Vitest
  // reads this same vite.config, so the PWA/react plugins are shared.
  test: {
    environment: 'jsdom',
    globals: true,
    include: ['src/**/*.{test,spec}.{js,jsx}'],
  }
})
