// Stands in for Electron's `app` when main-process modules run in plain Node (scripts/remux-e2e.ts).
import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const temp = join(tmpdir(), 'vela-e2e-temp')
mkdirSync(temp, { recursive: true })

export const app = {
  isPackaged: false,
  getAppPath: () => process.cwd(),
  getPath: (_name: string) => temp,
  on: () => {}
}
