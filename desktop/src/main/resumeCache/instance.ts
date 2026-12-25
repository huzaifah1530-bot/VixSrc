// The resume cache's folder and HLS service, made on first use. Kept apart from `index.ts` (which also needs the
// converter for Torrentio files) so the converter can reach the store without an import cycle.
import { app } from 'electron'
import { join } from 'node:path'
import { DESKTOP_UA } from '../http'
import { ResumeCacheService } from './service'
import { ResumeStore } from './store'

let store: ResumeStore | null = null
let service: ResumeCacheService | null = null

/** The cache folder (in the user's data folder, so it survives restarts). */
export function resumeStore(): ResumeStore {
  return (store ??= new ResumeStore(join(app.getPath('userData'), 'ResumeCache')))
}

export function resumeService(): ResumeCacheService {
  return (service ??= new ResumeCacheService(resumeStore(), DESKTOP_UA, m => console.log(m)))
}

/** The service only if something already made it (nothing to save or stop otherwise). */
export const existingService = () => service