// Backups on Android, end to end through the renderer's own buttons and commands: Export and Import from the app
// menu's commands (App.tsx, `menu` channel) and from Settings › Data, with the file pickers (window.vela.saveFile and
// openFile, VelaSystem's Storage Access Framework dialogs on the phone) replaced by stand-ins that keep the text.
// The library must come back exactly as it was, and the pickers' other answers (cancelled, not a backup) must leave
// it alone, with the same messages as desktop.
//
// Android projects only: the same code runs in Electron, but there the pickers are Electron's dialogs.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test as base, expect, type Page } from '@playwright/test'
const here = dirname(fileURLToPath(import.meta.url))
const images = resolve(here, '.cache/img')
const NOW = new Date('2026-12-27T19:30:00Z')
const test = base.extend<{ platform: string }>({ platform: ['win32', { option: true }] })
type Library = { favorites: object[]; recents: object[]; watchProgress: object[]; searchHistory: string[]; animeSearchHistory: string[] }
type Files = { saved: { name: string; contents: string }[]; next: string | null; saveAnswer: boolean; opened: number }
/** A title from the same TMDB fixtures the app reads (as screens.spec.ts seeds its library). */
async function item(page: Page, type: 'movie' | 'tv', id: number) {
  const res = await page.request.post('/__tmdb', { data: { path: `/${type}/${id}`, params: {}, credential: '' } })
  const { ok, data, error } = await res.json() as { ok: boolean; data: Record<string, any>; error?: string }
  if (!ok) throw new Error(error)
  return {
    tmdbId: String(id), type, title: data.title ?? data.name, description: data.overview ?? '',
    posterPath: data.poster_path ?? null, backdropPath: data.backdrop_path ?? null, rating: data.vote_average ?? null,
    year: String(data.release_date ?? data.first_air_date ?? '').slice(0, 4), popularity: data.popularity ?? 0,
  }
}
/**
 * A used library. Times are whole seconds: the backup writes dates as iOS reads them (Swift's .iso8601, no
 * fractions), and a library made on either app has them that way after one round trip.
 */
async function seededLibrary(page: Page): Promise<Library> {
  const [matrix, inception, got, breaking] = await Promise.all([item(page, 'movie', 603), item(page, 'movie', 27205), item(page, 'tv', 1399), item(page, 'tv', 1396)])
  const at = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
  return {
    favorites: [breaking, matrix],
    recents: [
      { ...got, resumeSeason: 3, resumeEpisode: 9, resumeTitle: 'The Rains of Castamere', updatedAt: at(2) },
      { ...matrix, resumeSeason: null, resumeEpisode: null, resumeTitle: null, updatedAt: at(5) },
      { ...inception, updatedAt: at(30) },
    ],
    watchProgress: [
      { id: 'tv:1399:3:9', position: 1900, duration: 3060, lastWatchedAt: at(2), completed: false },
      { id: 'movie:603', position: 2400, duration: 8160, lastWatchedAt: at(5), completed: false },
      { id: 'movie:27205', position: 8800, duration: 8880, lastWatchedAt: at(30), completed: true },
    ],
    searchHistory: ['batman', 'dune'],
    animeSearchHistory: ['frieren'],
  }
}
/** As screens.spec.ts opens the app: fixed clock, seeded Math.random, TMDB artwork from the cache, nothing else online. */
async function open(page: Page, platform: string, library: Library) {
  await page.clock.install({ time: NOW })
  await page.route(/^https?:\/\/(?!localhost:\d+\/)/, async route => {
    const url = new URL(route.request().url())
    if (url.hostname !== 'image.tmdb.org') return route.abort()
    const file = resolve(images, url.pathname.replace(/^\//, '').replace(/[^a-z0-9.]+/gi, '_'))
    if (!existsSync(file)) {
      const res = await route.fetch()
      if (!res.ok()) return route.fulfill({ response: res })
      mkdirSync(images, { recursive: true })
      writeFileSync(file, await res.body())
    }
    await route.fulfill({ body: readFileSync(file), contentType: url.pathname.endsWith('.png') ? 'image/png' : 'image/jpeg' })
  })
  await page.addInitScript(({ library }) => {
    let s = 0x9e3779b9
    Math.random = () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
    if (!sessionStorage.getItem('seeded')) {
      localStorage.setItem('vela_library', JSON.stringify({ state: library, version: 1 }))
      sessionStorage.setItem('seeded', '1')
    }
  }, { library })
  await page.goto(`/index.html?platform=${platform}`)
  await expect(page.locator('button.poster').first()).toBeVisible()
  // The pickers: saveFile keeps what it was given and answers `saveAnswer` (false is Cancel); openFile answers `next`
  // (null is Cancel).
  await page.evaluate(() => {
    const files: Files = { saved: [], next: null, saveAnswer: true, opened: 0 }
    ;(window as unknown as { __files: Files }).__files = files
    window.vela.saveFile = async (name, contents) => { files.saved.push({ name, contents }); return files.saveAnswer }
    window.vela.openFile = async () => { files.opened++; return files.next }
  })
}
const files = (page: Page) => page.evaluate(() => (window as unknown as { __files: Files }).__files)
const setFiles = (page: Page, change: Partial<Pick<Files, 'next' | 'saveAnswer'>>) =>
  page.evaluate(c => Object.assign((window as unknown as { __files: Files }).__files, c), change)
/** The library as the app has stored it. */
const stored = (page: Page) => page.evaluate(() => (JSON.parse(localStorage.getItem('vela_library') ?? 'null') as { state: Library }).state)
/** A command from the app menu, as Android's host sends it (host/events.ts). */
async function menu(page: Page, command: string) {
  const events = '/@fs/' + resolve(here, '../host/events.ts').replace(/\\/g, '/')
  await page.evaluate(async ([url, cmd]) => {
    const { emit } = await import(/* @vite-ignore */ url) as typeof import('../host/events')
    emit('menu', cmd)
  }, [events, command])
}
const panel = (page: Page) => page.locator('.settings-overlay-panel')
async function dataPane(page: Page) {
  await page.evaluate(() => window.vela.window.openSettings())
  await expect(panel(page)).toBeVisible()
  await panel(page).locator('.prefs-nav-item', { hasText: /^Data$/ }).click()
  await expect(panel(page).getByRole('button', { name: 'Export…', exact: true })).toBeVisible()
}
const button = (page: Page, name: string) => panel(page).getByRole('button', { name, exact: true })
const dialog = (page: Page) => page.getByRole('alertdialog')
/** Empties Continue watching and recent searches through Settings › Data, so an import has something to put back. */
async function clearHistory(page: Page) {
  await button(page, 'Clear').click()
  await expect(page.getByText('Recent searches cleared')).toBeVisible()
  await button(page, 'Clear…').click()
  await dialog(page).getByRole('button', { name: 'Clear history' }).click()
  await expect(page.getByText('Watch history cleared')).toBeVisible()
  const now = await stored(page)
  expect([now.recents, now.watchProgress, now.searchHistory, now.animeSearchHistory]).toEqual([[], [], [], []])
}
const withoutStamp = (text: string) => { const { exportedAt: _, ...rest } = JSON.parse(text) as Record<string, unknown>; return rest }
test.describe('backups', () => {
  test.beforeEach(({ platform }) => test.skip(platform !== 'android', 'The pickers are Electron dialogs on desktop'))
  test('export from the menu, import in Settings: the library comes back exactly', async ({ page, platform }) => {
    const library = await seededLibrary(page)
    await open(page, platform, library)
    const before = await stored(page)
    expect(before).toEqual(library)
    const continueRow = page.locator('section', { has: page.getByRole('heading', { name: 'Continue watching', exact: true }) }).locator('button.poster')
    await expect(continueRow.first()).toBeVisible()
    const shown = await continueRow.count()
    await menu(page, 'export')
    await expect(page.getByText('Backup exported')).toBeVisible()
    const saved = (await files(page)).saved
    expect(saved.map(f => f.name)).toEqual(['Vela Backup 2026-12-27.json'])
    const doc = JSON.parse(saved[0].contents)
    expect([doc.app, doc.version]).toEqual(['Vela', 1])
    expect(doc.exportedAt).toMatch(/^2026-12-27T19:\d\d:\d\dZ$/)
    expect({ favorites: doc.favorites, recents: doc.recents, watchProgress: doc.watchProgress, searchHistory: doc.searchHistory, animeSearchHistory: doc.animeSearchHistory })
      .toEqual(JSON.parse(JSON.stringify(library)))
    await dataPane(page)
    await clearHistory(page)
    await setFiles(page, { next: saved[0].contents })
    await button(page, 'Import…').click()
    await expect(dialog(page)).toContainText('Replace everything with this backup?')
    await dialog(page).getByRole('button', { name: 'Replace', exact: true }).click()
    await expect(page.getByText('Backup imported')).toBeVisible()
    expect(await stored(page)).toEqual(before)
    // The view follows: what was cleared is back on Home.
    await page.evaluate(() => window.vela.window.close())
    await expect(continueRow).toHaveCount(shown)
    // And a second export, now from Settings, is the same document.
    await dataPane(page)
    await button(page, 'Export…').click()
    await expect.poll(async () => (await files(page)).saved.length).toBe(2)
    expect(withoutStamp((await files(page)).saved[1].contents)).toEqual(withoutStamp(saved[0].contents))
  })
  test('export in Settings, import from the menu, and the pickers’ other answers', async ({ page, platform }) => {
    const library = await seededLibrary(page)
    await open(page, platform, library)
    const before = await stored(page)
    await dataPane(page)
    // Cancelled save: nothing is said.
    await setFiles(page, { saveAnswer: false })
    await button(page, 'Export…').click()
    await expect.poll(async () => (await files(page)).saved.length).toBe(1)
    await page.waitForTimeout(300)
    await expect(page.getByText('Backup exported')).toHaveCount(0)
    await setFiles(page, { saveAnswer: true })
    await button(page, 'Export…').click()
    await expect(page.getByText('Backup exported')).toBeVisible()
    const backup = (await files(page)).saved[1].contents
    await clearHistory(page)
    const cleared = await stored(page)
    await page.evaluate(() => window.vela.window.close())
    await expect(panel(page)).toHaveCount(0)
    // Cancelled open: no question, nothing changes.
    await setFiles(page, { next: null })
    await menu(page, 'import')
    await expect.poll(async () => (await files(page)).opened).toBe(1)
    await page.waitForTimeout(300)
    await expect(dialog(page)).toHaveCount(0)
    expect(await stored(page)).toEqual(cleared)
    // A file that isn't a backup: desktop's message, nothing changes.
    await setFiles(page, { next: JSON.stringify({ app: 'Something else', favorites: [] }) })
    await menu(page, 'import')
    await expect(page.getByText('That file isn’t a Vela backup')).toBeVisible()
    await expect(dialog(page)).toHaveCount(0)
    expect(await stored(page)).toEqual(cleared)
    // A backup, then Cancel at the question: nothing changes.
    await setFiles(page, { next: backup })
    await menu(page, 'import')
    await expect(dialog(page)).toContainText('Replace everything with this backup?')
    await dialog(page).getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(dialog(page)).toHaveCount(0)
    expect(await stored(page)).toEqual(cleared)
    // And Replace: everything is back.
    await menu(page, 'import')
    await dialog(page).getByRole('button', { name: 'Replace', exact: true }).click()
    await expect(page.getByText('Backup imported')).toBeVisible()
    expect(await stored(page)).toEqual(before)
  })
})
