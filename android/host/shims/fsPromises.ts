// `node:fs/promises` for desktop/src/main on Android: the promise forms in fs.ts, over the same in-memory files.
// `open` (file handles) isn't here and throws NotOnAndroidError when called.
import { promises } from './fs'

export const {
  readFile, writeFile, appendFile, unlink, mkdir, rm, rmdir, stat, lstat, rename, readdir, access, copyFile, cp, statfs,
  realpath, mkdtemp, truncate, open, constants,
} = promises

export type FileHandle = any

export default promises
