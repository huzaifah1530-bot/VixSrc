// `node:child_process` on Android: there are no child processes (FFmpeg and the system tools the desktop runs).
// Importing works; calling anything throws NotOnAndroidError (see unavailable.ts).
import { notOnAndroid } from './unavailable'

export const spawn = notOnAndroid('node:child_process.spawn')
export const spawnSync = notOnAndroid('node:child_process.spawnSync')
export const exec = notOnAndroid('node:child_process.exec')
export const execSync = notOnAndroid('node:child_process.execSync')
export const execFile = notOnAndroid('node:child_process.execFile')
export const execFileSync = notOnAndroid('node:child_process.execFileSync')
export const fork = notOnAndroid('node:child_process.fork')

export type ChildProcess = any
export type SpawnOptions = any
export type ExecFileOptions = any

export default { spawn, spawnSync, exec, execSync, execFile, execFileSync, fork }
