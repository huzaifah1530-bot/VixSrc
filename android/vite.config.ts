// Builds the desktop renderer (desktop/src/renderer) for the Android WebView. Same aliases and plugins as the
// renderer section of desktop/electron.vite.config.ts, so both builds compile the same code the same way; the
// only additions are the Android boot entry (web/), __VELA_TARGET__, and build/nodeShims.ts, which lets the Android host
// import desktop/src/main modules unchanged.
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { nodeShims } from './build/nodeShims'

const here = dirname(fileURLToPath(import.meta.url))
const desktop = resolve(here, '../desktop')
// One version for both apps: the APK's versionName comes from the same file (native/app/build.gradle).
const { version } = JSON.parse(readFileSync(resolve(desktop, 'package.json'), 'utf8')) as { version: string }

export default defineConfig({
  root: resolve(here, 'web'),
  base: './',
  resolve: {
    alias: {
      '@shared': resolve(desktop, 'src/shared'),
      '@': resolve(desktop, 'src/renderer'),
    },
  },
  define: { __VELA_TARGET__: JSON.stringify('android'), __VELA_VERSION__: JSON.stringify(version) },
  plugins: [react(), ...nodeShims()],
  worker: { format: 'es' },
  build: {
    outDir: resolve(here, 'dist'),
    emptyOutDir: true,
    // Every System WebView that still gets updates is far newer than this.
    target: 'es2022',
  },
  server: { fs: { allow: [here, desktop] } },
})
