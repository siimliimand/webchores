import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

/**
 * The dev origin is pinned to the manifest: `externally_connectable.matches`
 * in apps/extension/wxt.config.ts allows exactly `http://localhost:5173/*`
 * and `http://127.0.0.1:5173/*`. The production origin joined them at deploy
 * (task 9.12: dev origins on every build + `https://backend.example.invalid/*`
 * by default on the production build — override with PROD_WEB_ORIGIN).
 *
 * `strictPort` keeps that contract honest: if 5173 is taken, the dev server
 * FAILS instead of silently moving to a port the extension ignores (the
 * bring-forward page would degrade to its fallback text for every visitor).
 *
 * The `/api` proxy makes the backend same-origin for the browser (cookies,
 * no CORS): it forwards to the API host — default `http://localhost:3000`,
 * the backend's PORT env default; override with BWA_API_TARGET. At deploy
 * the API host serves both the static dist and `/api`, so the same
 * same-origin `/api/v1` + `/api/auth` base paths work unchanged (README).
 */
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': {
        target: process.env.BWA_API_TARGET ?? 'http://localhost:3000',
        // The backend's Better Auth origin check sees the browser's
        // Origin header — do not rewrite Host, keep it honest.
        changeOrigin: false,
      },
    },
  },
})
