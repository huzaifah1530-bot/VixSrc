// Serves the renderer for the screenshot harness. Same aliases and plugins as ../vite.config.ts (including the Node shims,
// so host code that imports desktop/src/main loads here as it does in the APK).
//
// TMDB calls arrive at /__tmdb and are answered from fixtures/tmdb/, one file per request. A request with no
// fixture fails unless VELA_RECORD=1, which fetches it from TMDB once and saves it. Frozen answers keep the
// screenshots stable while TMDB's trending lists change every day.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { nodeShims } from '../build/nodeShims'
import { tmdbRequest } from '../../desktop/src/core/tmdb'

const here = dirname(fileURLToPath(import.meta.url))
const desktop = resolve(here, '../../desktop')
const fixtures = resolve(here, 'fixtures/tmdb')
const record = process.env.VELA_RECORD === '1'
const { version } = JSON.parse(readFileSync(resolve(desktop, 'package.json'), 'utf8')) as { version: string }

type Call = { path: string; params: Record<string, string | number | undefined>; credential: string }

/** One file per request, named so a reader can see what it is: `movie-603__<hash>.json`. */
function fixtureFile({ path, params }: Call): string {
  const query = Object.entries(params).filter(([, v]) => v !== undefined && v !== '').sort(([a], [b]) => a.localeCompare(b))
  const hash = createHash('sha256').update(path + '?' + JSON.stringify(query)).digest('hex').slice(0, 12)
  const name = path.replace(/^\//, '').replace(/[^a-z0-9]+/gi, '-').slice(0, 60)
  return resolve(fixtures, `${name}__${hash}.json`)
}

function tmdbFixtures(): Plugin {
  return {
    name: 'vela-tmdb-fixtures',
    configureServer(server) {
      server.middlewares.use('/__tmdb', (req, res) => {
        let raw = ''
        req.on('data', chunk => { raw += chunk })
        req.on('end', async () => {
          const reply = (body: unknown) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)) }
          try {
            const call = JSON.parse(raw) as Call
            const file = fixtureFile(call)
            if (existsSync(file)) return reply({ ok: true, data: JSON.parse(readFileSync(file, 'utf8')) })
            if (!record) return reply({ ok: false, error: `No TMDB fixture for ${call.path} ${JSON.stringify(call.params)} (run with VELA_RECORD=1)` })
            // The viewer's own key never reaches a fixture run: recording always uses Vela's default.
            const data = await tmdbRequest(call.path, call.params, undefined)
            mkdirSync(fixtures, { recursive: true })
            writeFileSync(file, JSON.stringify(data))
            reply({ ok: true, data })
          } catch (e) {
            reply({ ok: false, error: (e as Error).message })
          }
        })
      })
    },
  }
}

export default defineConfig({
  root: here,
  resolve: {
    alias: {
      '@shared': resolve(desktop, 'src/shared'),
      '@': resolve(desktop, 'src/renderer'),
    },
  },
  define: { __VELA_TARGET__: JSON.stringify('android'), __VELA_VERSION__: JSON.stringify(version) },
  plugins: [react(), ...nodeShims(), tmdbFixtures()],
  worker: { format: 'es' },
  server: { port: 5199, strictPort: true, fs: { allow: [resolve(here, '..'), desktop] } },
})
