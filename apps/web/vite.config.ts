import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

/**
 * The dev origin is pinned to the manifest: `externally_connectable.matches`
 * in apps/extension/wxt.config.ts allows exactly `http://localhost:5173/*`
 * and `http://127.0.0.1:5173/*`. The production origin is appended there at
 * deploy (task 9.12) — until then only the local pair works.
 *
 * `strictPort` keeps that contract honest: if 5173 is taken, the dev server
 * FAILS instead of silently moving to a port the extension ignores (the
 * bring-forward page would degrade to its fallback text for every visitor).
 */
export default defineConfig({
  plugins: [react()],
  server: { port: 5173, strictPort: true },
})
