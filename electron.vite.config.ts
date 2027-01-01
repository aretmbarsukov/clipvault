import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'electron-vite'
import type { Plugin } from 'vite'

/** Послаблення CSP потрібні лише dev-серверу Vite, у збірку вони не потрапляють. */
const strictCsp: Plugin = {
  name: 'strict-csp',
  apply: 'build',
  transformIndexHtml: (html) => html.replace("script-src 'self' 'unsafe-inline'", "script-src 'self'").replace(' ws://localhost:*', '')
}

const alias = { '@shared': resolve('src/shared') }

export default defineConfig({
  main: { resolve: { alias } },
  // Пісочниця Electron приймає лише CommonJS-preload.
  preload: { resolve: { alias }, build: { rollupOptions: { output: { format: 'cjs' } } } },
  renderer: { resolve: { alias }, plugins: [react(), tailwindcss(), strictCsp] }
})
