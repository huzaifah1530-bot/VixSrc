// What Settings shows for each saved copy: the title and its picture. Kept beside the cache (info.json), apart from
// the entries themselves, because a playback names the title before (and however) its entry is made.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export interface TitleInfo { title: string; art: string }

export const INFO_FILE = 'info.json'

export class TitleInfoStore {
  private info = new Map<string, TitleInfo & { at: number }>()

  constructor(private root: string, private now: () => number = Date.now) {
    try {
      for (const [key, v] of Object.entries(JSON.parse(readFileSync(join(root, INFO_FILE), 'utf8')) as Record<string, TitleInfo & { at: number }>)) {
        if (v && typeof v.title === 'string') this.info.set(key, v)
      }
    } catch { /* none yet */ }
  }

  private save() {
    try { writeFileSync(join(this.root, INFO_FILE), JSON.stringify(Object.fromEntries(this.info))) } catch { /* names are only for show */ }
  }

  set(key: string, info: TitleInfo) {
    this.info.set(key, { ...info, at: this.now() })
    this.save()
  }

  get(key: string): TitleInfo | null { return this.info.get(key) ?? null }

  delete(key: string) {
    if (this.info.delete(key)) this.save()
  }

  clear() {
    this.info.clear()
    this.save()
  }

  /** Names of titles with nothing saved, once they are older than any copy could be. */
  purge(keep: (key: string) => boolean, maxAge: number) {
    let changed = false
    for (const [key, v] of this.info) if (!keep(key) && this.now() - v.at > maxAge) { this.info.delete(key); changed = true }
    if (changed) this.save()
  }
}
