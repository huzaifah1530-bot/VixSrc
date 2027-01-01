// The desktop layout in Android windows narrower or shorter than Electron allows (its main window's minimum is
// 960 × 600): a tablet held upright, split screen, a landscape tablet with the keyboard up. Driven by touch, as the
// device is (hasTouch and isMobile in playwright.config.ts), so hover never applies and scroll bars are the
// overlay kind. Data is fixed the same way as screens.spec.ts.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, expect, type Locator, type Page } from '@playwright/test'
const here = dirname(fileURLToPath(import.meta.url))
const images = resolve(here, '.cache/img')
const NOW = new Date('2026-12-27T19:30:00Z')
type Item = { tmdbId: string; type: 'movie' | 'tv'; title: string; description: string; posterPath: string | null; backdropPath: string | null; rating: number | null; year: string; popularity: number }
async function item(page: Page, type: 'movie' | 'tv', id: number): Promise<Item> {
  const res = await page.request.post('/__tmdb', { data: { path: `/${type}/${id}`, params: {}, credential: '' } })
  const { ok, data, error } = await res.json() as { ok: boolean; data: Record<string, any>; error?: string }
  if (!ok) throw new Error(error)
  return {
    tmdbId: String(id), type, title: data.title ?? data.name, description: data.overview ?? '',
    posterPath: data.poster_path ?? null, backdropPath: data.backdrop_path ?? null, rating: data.vote_average ?? null,
    year: String(data.release_date ?? data.first_air_date ?? '').slice(0, 4), popularity: data.popularity ?? 0,
  }
}
async function seededLibrary(page: Page) {
  const [matrix, inception, got, breaking] = await Promise.all([item(page, 'movie', 603), item(page, 'movie', 27205), item(page, 'tv', 1399), item(page, 'tv', 1396)])
  const at = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString()
  return {
    favorites: [breaking, matrix],
    recents: [
      { ...got, resumeSeason: 3, resumeEpisode: 9, resumeTitle: 'The Rains of Castamere', updatedAt: at(2) },
      { ...matrix, updatedAt: at(5) },
      { ...inception, updatedAt: at(30) },
    ],
    watchProgress: [
      { id: 'tv:1399:3:9', position: 1900, duration: 3060, lastWatchedAt: at(2), completed: false },
      { id: 'movie:603', position: 2400, duration: 8160, lastWatchedAt: at(5), completed: false },
      { id: 'movie:27205', position: 6100, duration: 8880, lastWatchedAt: at(30), completed: false },
    ],
    searchHistory: ['batman', 'dune'],
    animeSearchHistory: [],
  }
}
async function open(page: Page, opts: { library?: object; hash?: string } = {}) {
  await page.clock.install({ time: NOW })
  await page.route(/^https?:\/\/(?!localhost:5199)/, async route => {
    const url = new URL(route.request().url())
    if (url.hostname !== 'image.tmdb.org') return route.abort()
    const file = resolve(images, url.pathname.replace(/^\//, '').replace(/[^a-z0-9.]+/gi, '_'))
    if (!existsSync(file)) {
      const res = await route.fetch()
      if (!res.ok()) return route.fulfill({ response: res })
      mkdirSync(images, { recursive: true })
      writeFileSync(file, await res.body())
    }
    await route.fulfill({ body: readFileSync(file), contentType: url.pathname.endsWith('.png') ? 'image/png' : url.pathname.endsWith('.svg') ? 'image/svg+xml' : 'image/jpeg' })
  })
  await page.addInitScript(({ library }) => {
    let s = 0x9e3779b9
    Math.random = () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
    if (library && !sessionStorage.getItem('seeded')) {
      localStorage.setItem('vela_library', JSON.stringify({ state: library, version: 1 }))
      sessionStorage.setItem('seeded', '1')
    }
    document.addEventListener('DOMContentLoaded', () => {
      const style = document.createElement('style')
      style.textContent = '.dot-fill { animation: none !important; }'
      document.head.append(style)
    })
  }, { library: opts.library ?? null })
  await page.goto(`/index.html?platform=android${opts.hash ? '#' + opts.hash : ''}`)
}
async function settled(page: Page) {
  await page.waitForFunction(() => document.fonts.status === 'loaded' && [...document.images].every(i => i.loading === 'lazy' || i.complete))
  await page.waitForFunction(() => [...document.images].every(i => {
    const r = i.getBoundingClientRect()
    if (r.width === 0 || r.bottom <= 0 || r.top >= innerHeight || r.right <= 0 || r.left >= innerWidth) return true
    return i.complete && (!i.closest('.poster-art') || i.classList.contains('is-loaded') || i.naturalWidth === 0)
  }), undefined, { timeout: 15_000 }).catch(() => {})
  await page.waitForTimeout(50)
  await page.waitForFunction(() => document.getAnimations().every(a => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity), undefined, { timeout: 10_000 })
  await page.waitForTimeout(150)
}
/** Nothing may stick out sideways: the window can't be scrolled that way, so whatever is out there is cut off. */
async function noSidewaysOverflow(page: Page) {
  const over = await page.evaluate(() => {
    const out: string[] = []
    const w = document.documentElement.clientWidth
    for (const el of document.querySelectorAll<HTMLElement>('.app *')) {
      const r = el.getBoundingClientRect()
      if (r.width === 0 || r.height === 0 || r.right <= w + 1) continue
      // Inside something that scrolls or clips sideways (a row) is fine.
      let p = el.parentElement, clipped = false
      while (p && p !== document.body) {
        const s = getComputedStyle(p)
        if (s.overflowX !== 'visible' && p.getBoundingClientRect().right <= w + 1) { clipped = true; break }
        p = p.parentElement
      }
      if (!clipped) out.push(`${el.tagName.toLowerCase()}.${[...el.classList].join('.')} right=${Math.round(r.right)}`)
    }
    return out.slice(0, 8)
  })
  expect.soft(over, 'elements past the right edge of the window').toEqual([])
}
async function shot(page: Page, name: string) {
  await settled(page)
  await noSidewaysOverflow(page)
  await expect(page).toHaveScreenshot(name + '.png')
}
async function tap(page: Page, target: Locator) {
  await target.waitFor()
  await target.scrollIntoViewIfNeeded()
  const box = await target.boundingBox()
  if (!box) throw new Error('not on screen')
  await page.touchscreen.tap(box.x + box.width / 2, Math.min(box.y + box.height / 2, (page.viewportSize()?.height ?? 0) - 40))
}
const posterIn = (page: Page, row: string) => page.locator('section', { has: page.getByRole('heading', { name: row, exact: true }) }).locator('button.poster')
test('home', async ({ page }) => {
  await open(page, { library: await seededLibrary(page) })
  await expect(posterIn(page, 'Continue watching').first()).toBeVisible()
  await shot(page, 'home')
  await page.locator('.content').evaluate(el => el.scrollTo(0, 820))
  await shot(page, 'home-rows')
})
test('home, loading', async ({ page }) => {
  await page.route('**/__tmdb', () => { /* never answers */ })
  await open(page)
  await expect(page.locator('.skeleton').first()).toBeVisible()
  await page.waitForFunction(() => document.fonts.status === 'loaded')
  await page.waitForTimeout(300)
  await noSidewaysOverflow(page)
  await expect(page).toHaveScreenshot('home-loading.png', { animations: 'disabled' })
})
test('home, offline', async ({ page }) => {
  await page.route('**/__tmdb', route => route.fulfill({ json: { ok: false, error: 'Failed to fetch' } }))
  await open(page)
  await expect(page.getByRole('button', { name: /try again|retry/i }).first()).toBeVisible()
  await shot(page, 'home-offline')
})
test('movie details', async ({ page }) => {
  await open(page, { library: await seededLibrary(page) })
  await tap(page, posterIn(page, 'Continue watching').nth(1))
  await expect(page.getByRole('button', { name: /^(Play|Resume)/ }).first()).toBeVisible()
  await shot(page, 'details-movie')
})
test('show details', async ({ page }) => {
  await open(page, { library: await seededLibrary(page) })
  await tap(page, posterIn(page, 'Continue watching').first())
  await expect(page.locator('.episode').first()).toBeVisible()
  await shot(page, 'details-tv')
  await page.locator('.content').evaluate(el => el.scrollTo(0, el.scrollHeight))
  await shot(page, 'details-tv-end')
})
test('search', async ({ page }) => {
  await open(page)
  await page.getByPlaceholder(/Search/).fill('batman')
  await expect(page.getByRole('heading', { name: /Results for/ })).toBeVisible()
  await shot(page, 'search')
})
test('favourites', async ({ page }) => {
  await open(page, { library: await seededLibrary(page) })
  await tap(page, page.locator('.sidebar-item', { hasText: 'Favourites' }))
  await expect(page.locator('button.poster').first()).toBeVisible()
  await shot(page, 'favourites')
})
test('favourites, empty', async ({ page }) => {
  await open(page)
  await tap(page, page.locator('.sidebar-item', { hasText: 'Favourites' }))
  await expect(page.getByText('No favourites yet')).toBeVisible()
  await shot(page, 'favourites-empty')
})
test('poster menu', async ({ page }) => {
  await open(page, { library: await seededLibrary(page) })
  // A long press arrives as a contextmenu event at the finger, which is what Chromium sends on Android.
  await expect(posterIn(page, 'Continue watching').first()).toBeVisible()
  await settled(page)
  const poster = posterIn(page, 'Continue watching').first()
  await poster.scrollIntoViewIfNeeded()
  const box = await poster.boundingBox()
  if (!box) throw new Error('not on screen')
  await poster.evaluate((el, [x, y]) => el.dispatchEvent(new MouseEvent('contextmenu', { clientX: x, clientY: y, button: 2, bubbles: true, cancelable: true })), [box.x + box.width / 2, box.y + box.height / 3])
  await expect(page.getByRole('menu')).toBeVisible()
  await shot(page, 'poster-menu')
})
test('anime', async ({ page }) => {
  await open(page)
  await tap(page, page.locator('.sidebar-item', { hasText: 'Anime' }))
  await page.waitForTimeout(500)
  await shot(page, 'anime')
})