// The screens that must look the same in the Electron app and the Android build's desktop layout, in their normal,
// empty, loading and error states. Data is fixed (TMDB fixtures, a seeded library, a fixed clock, seeded
// Math.random), so a changed screenshot means the code changed.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test as base, expect, type Locator, type Page } from '@playwright/test'

const here = dirname(fileURLToPath(import.meta.url))
const images = resolve(here, '.cache/img')
const NOW = new Date('2026-12-27T19:30:00Z')

const test = base.extend<{ platform: string }>({ platform: ['win32', { option: true }] })

type Item = { tmdbId: string; type: 'movie' | 'tv'; title: string; description: string; posterPath: string | null; backdropPath: string | null; rating: number | null; year: string; popularity: number }

/** Titles for the seeded library, read from the same fixtures the app uses. */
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

/** A library with things to continue and favourites, as a viewer who has used the app for a while has. */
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

async function open(page: Page, platform: string, opts: { library?: object; hash?: string } = {}) {
  await page.clock.install({ time: NOW })
  // Nothing leaves the machine except TMDB artwork, which is kept in .cache/ after the first run.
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
    // Seeded, so recommendations and anything else that shuffles come out the same every run.
    let s = 0x9e3779b9
    Math.random = () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
    if (library && !sessionStorage.getItem('seeded')) {
      localStorage.setItem('vela_library', JSON.stringify({ state: library, version: 1 }))
      sessionStorage.setItem('seeded', '1')
    }
    // The banner moves on when its dot finishes filling; held still so every shot shows the first title.
    document.addEventListener('DOMContentLoaded', () => {
      const style = document.createElement('style')
      style.textContent = '.dot-fill { animation: none !important; }'
      document.head.append(style)
    })
  }, { library: opts.library ?? null })
  await page.goto(`/index.html?platform=${platform}${opts.hash ? '#' + opts.hash : ''}`)
}

/** Waits until the screen has stopped moving: artwork decoded, entrance animations finished. */
async function settled(page: Page) {
  // Eager artwork (banner, logo) must be there. Lazy posters and cast photos load when Chromium decides they're
  // near; ones under a row's edge fade may never start, so they get a few seconds and no more.
  await page.waitForFunction(() => document.fonts.status === 'loaded' && [...document.images].every(i => i.loading === 'lazy' || i.complete))
  // A poster is done when React has marked it loaded, which starts its fade-in; the fade is then a running
  // transition, which the last wait covers.
  await page.waitForFunction(() => [...document.images].every(i => {
    const r = i.getBoundingClientRect()
    if (r.width === 0 || r.bottom <= 0 || r.top >= innerHeight || r.right <= 0 || r.left >= innerWidth) return true
    return i.complete && (!i.closest('.poster-art') || i.classList.contains('is-loaded') || i.naturalWidth === 0)
  }), undefined, { timeout: 15_000 }).catch(async () => {
    // Not fatal (a row's edge fade can hold one back for good), but named, so a flaky shot is easy to explain.
    const waiting = await page.evaluate(() => [...document.images].filter(i => { const r = i.getBoundingClientRect(); return r.width > 0 && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth && !i.complete }).map(i => i.currentSrc || i.src))
    test.info().annotations.push({ type: 'warning', description: `images still loading: ${waiting.join(', ')}` })
  })
  await page.waitForTimeout(50)
  await page.waitForFunction(() => document.getAnimations().every(a => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity), undefined, { timeout: 10_000 })
  await page.waitForTimeout(150)
}

async function shot(page: Page, name: string) {
  await settled(page)
  // Nothing a user can do scrolls the root; if it moved, the shot would be of a state no one sees.
  expect(await page.evaluate(() => document.scrollingElement?.scrollTop)).toBe(0)
  await expect(page).toHaveScreenshot(name + '.png')
}

/**
 * Clicks with the real mouse at the element's centre, without Playwright's scroll-into-view. The page's ambient
 * backdrop is 110vh tall, so the root can be scrolled from script even though no user can scroll it. Playwright's
 * scroll-into-view moves it 20px, which shifts the whole window and, under a still pointer, sets off a hover card.
 */
async function press(page: Page, target: Locator, button: 'left' | 'right' = 'left') {
  await target.waitFor()
  const box = await target.boundingBox()
  if (!box) throw new Error('not on screen')
  const x = box.x + box.width / 2
  const y = Math.min(box.y + box.height / 2, (page.viewportSize()?.height ?? 0) - 40)
  await page.mouse.move(x, y)
  await page.mouse.down({ button })
  await page.mouse.up({ button })
  expect(await page.evaluate(() => document.scrollingElement?.scrollTop)).toBe(0)
}

const content = (page: Page) => page.locator('.content')
const posterIn = (page: Page, row: string) => page.locator('section', { has: page.getByRole('heading', { name: row, exact: true }) }).locator('button.poster')

test.describe('main window', () => {
  test('home', async ({ page, platform }) => {
    await open(page, platform, { library: await seededLibrary(page) })
    await expect(posterIn(page, 'Continue watching').first()).toBeVisible()
    await shot(page, 'home')
    await content(page).evaluate(el => el.scrollTo(0, 820))
    await shot(page, 'home-rows')
  })

  test('home, first run', async ({ page, platform }) => {
    await open(page, platform)
    await expect(page.locator('button.poster').first()).toBeVisible()
    await shot(page, 'home-first-run')
  })

  test('home, loading', async ({ page, platform }) => {
    await page.route('**/__tmdb', () => { /* never answers */ })
    await open(page, platform)
    await expect(page.locator('.skeleton').first()).toBeVisible()
    await page.waitForFunction(() => document.fonts.status === 'loaded')
    await page.waitForTimeout(300)
    await expect(page).toHaveScreenshot('home-loading.png', { animations: 'disabled' })
  })

  test('home, offline', async ({ page, platform }) => {
    await page.route('**/__tmdb', route => route.fulfill({ json: { ok: false, error: 'Failed to fetch' } }))
    await open(page, platform)
    await expect(page.getByRole('button', { name: /try again|retry/i }).first()).toBeVisible()
    await shot(page, 'home-offline')
  })

  test('movie details', async ({ page, platform }) => {
    await open(page, platform, { library: await seededLibrary(page) })
    await press(page, posterIn(page, 'Continue watching').nth(1))
    await expect(page.getByRole('button', { name: /^(Play|Resume)/ }).first()).toBeVisible()
    await shot(page, 'details-movie')
  })

  test('show details', async ({ page, platform }) => {
    await open(page, platform, { library: await seededLibrary(page) })
    await press(page, posterIn(page, 'Continue watching').first())
    await expect(page.locator('.episode').first()).toBeVisible()
    await shot(page, 'details-tv')
  })

  test('search', async ({ page, platform }) => {
    await open(page, platform)
    await page.getByPlaceholder(/Search/).fill('batman')
    await expect(page.getByRole('heading', { name: /Results for/ })).toBeVisible()
    await shot(page, 'search')
    await page.getByPlaceholder(/Search/).fill('zzqxv nothing')
    await expect(page.getByText(/No results for/)).toBeVisible()
    await shot(page, 'search-empty')
  })

  test('favourites', async ({ page, platform }) => {
    await open(page, platform, { library: await seededLibrary(page) })
    await page.locator('.sidebar-item', { hasText: 'Favourites' }).click()
    await expect(page.locator('button.poster').first()).toBeVisible()
    await shot(page, 'favourites')
  })

  test('favourites, empty', async ({ page, platform }) => {
    await open(page, platform)
    await page.locator('.sidebar-item', { hasText: 'Favourites' }).click()
    await expect(page.getByText('No favourites yet')).toBeVisible()
    await shot(page, 'favourites-empty')
  })

  test('sidebar collapsed', async ({ page, platform }) => {
    await open(page, platform, { library: await seededLibrary(page) })
    await page.locator('.sidebar-item', { hasText: 'Collapse' }).click()
    await shot(page, 'sidebar-collapsed')
  })

  test('poster menu', async ({ page, platform }) => {
    await open(page, platform, { library: await seededLibrary(page) })
    await press(page, posterIn(page, 'Continue watching').first(), 'right')
    await expect(page.getByRole('menu')).toBeVisible()
    await shot(page, 'poster-menu')
  })
})

test.describe('settings window', () => {
  // The settings window is a fixed 760 × 620 on desktop, so one size is enough.
  test.beforeEach(({}, info) => test.skip(!info.project.name.endsWith('-1280'), 'drawn once per platform'))
  test.use({ viewport: { width: 760, height: 620 } })

  for (const section of ['Account', 'General', 'Playback', 'Appearance', 'Servers', 'Anime', 'Devices', 'Data']) {
    test(`settings ${section}`, async ({ page, platform }) => {
      await open(page, platform, { hash: 'settings' })
      await page.locator('button', { hasText: new RegExp(`^${section}$`) }).first().click()
      await shot(page, `settings-${section.toLowerCase()}`)
    })
  }
})
