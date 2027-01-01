// Settings inside the main window on Android (PLAN-android.md, Part 1: "window.openSettings, showMainWindow"):
// the desktop's 760 × 620 Settings window drawn as a panel over the dimmed main window. Each section is shot whole
// and as the panel alone; the panel is then compared with the Settings window's own shot (screens.spec.ts,
// win32-1280/settings-*.png), which it must match apart from its close button and corners.
//
// Android projects only: on desktop Settings is a window of its own, and nothing here draws.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test as base, expect, type Page } from '@playwright/test'
const here = dirname(fileURLToPath(import.meta.url))
const images = resolve(here, '.cache/img')
const NOW = new Date('2026-12-27T19:30:00Z')
const test = base.extend<{ platform: string }>({ platform: ['win32', { option: true }] })
const sections = ['Account', 'General', 'Playback', 'Appearance', 'Servers', 'Anime', 'Devices', 'Data']

/** As screens.spec.ts opens the app: fixed clock, seeded Math.random, TMDB artwork from the cache, nothing else online. */
async function open(page: Page, platform: string) {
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
  await page.addInitScript(() => {
    let s = 0x9e3779b9
    Math.random = () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
    document.addEventListener('DOMContentLoaded', () => {
      const style = document.createElement('style')
      style.textContent = '.dot-fill { animation: none !important; }'
      document.head.append(style)
    })
  })
  await page.goto(`/index.html?platform=${platform}`)
  await expect(page.locator('button.poster').first()).toBeVisible()
  // The harness builds window.vela from createAndroidHost; until android/host/index.ts takes these three calls from
  // host/settings.ts, put them in here, from the same module the APK uses.
  const settingsHost = '/@fs/' + resolve(here, '../host/settings.ts').replace(/\\/g, '/')
  await page.evaluate(async url => {
    const { createSettingsHost } = await import(/* @vite-ignore */ url) as typeof import('../host/settings')
    const host = createSettingsHost()
    Object.assign(window.vela.window, host.window)
    window.vela.showMainWindow = host.showMainWindow
  }, settingsHost)
}

/** Waits until nothing moves: fonts and visible artwork loaded, entrance animations finished. */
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

const overlay = (page: Page) => page.locator('.settings-overlay')
const panel = (page: Page) => page.locator('.settings-overlay-panel')

async function openSettings(page: Page) {
  await page.evaluate(() => window.vela.window.openSettings())
  await expect(panel(page)).toBeVisible()
}

/** Pixels that differ (by more than antialiasing) between two PNGs of the same size, and where. */
async function diff(page: Page, a: Buffer, b: Buffer) {
  return page.evaluate(async ([ua, ub]) => {
    const load = (u: string) => new Promise<HTMLImageElement>(ok => { const i = new Image(); i.onload = () => ok(i); i.src = u })
    const [ia, ib] = await Promise.all([load(ua), load(ub)])
    const w = Math.max(ia.width, ib.width), h = Math.max(ia.height, ib.height)
    const px = (img: HTMLImageElement) => { const c = new OffscreenCanvas(w, h), g = c.getContext('2d')!; g.drawImage(img, 0, 0); return g.getImageData(0, 0, w, h).data }
    const da = px(ia), db = px(ib)
    let n = 0, x0 = w, y0 = h, x1 = -1, y1 = -1
    for (let i = 0; i < da.length; i += 4) {
      if (Math.abs(da[i] - db[i]) + Math.abs(da[i + 1] - db[i + 1]) + Math.abs(da[i + 2] - db[i + 2]) <= 24) continue
      n++; const p = i / 4, x = p % w, y = (p / w) | 0
      x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y)
    }
    return { n, box: n ? [x0, y0, x1, y1] : null, sizes: [ia.width, ia.height, ib.width, ib.height] }
  }, ['data:image/png;base64,' + a.toString('base64'), 'data:image/png;base64,' + b.toString('base64')])
}

test.describe('settings over the main window', () => {
  test.beforeEach(({ platform }) => test.skip(platform !== 'android', 'Settings is its own window on desktop'))

  for (const section of sections) {
    test(`settings overlay ${section}`, async ({ page, platform }, info) => {
      await open(page, platform)
      await openSettings(page)
      await panel(page).locator('.prefs-nav-item', { hasText: new RegExp(`^${section}$`) }).click()
      await settled(page)
      await expect(page).toHaveScreenshot(`settings-overlay-${section.toLowerCase()}.png`)
      await expect(panel(page)).toHaveScreenshot(`settings-overlay-${section.toLowerCase()}-panel.png`)
      // Against the Settings window on Windows. Reported, not asserted: the close button, the corners and the
      // Playback section's "Open Android settings" are meant to differ.
      const reference = resolve(here, `.screens/win32-1280/settings-${section.toLowerCase()}.png`)
      if (existsSync(reference)) {
        const r = await diff(page, await panel(page).screenshot(), readFileSync(reference))
        const description = `${info.project.name} ${section}: ${r.n} px differ from win32 settings-${section.toLowerCase()}.png${r.box ? ` within [${r.box.join(', ')}]` : ''} (sizes ${r.sizes.join('×')})`
        info.annotations.push({ type: 'compare', description })
        console.log(description)
      }
    })
  }

  test('settings overlay closes with Escape and gives focus back', async ({ page, platform }) => {
    await open(page, platform)
    const opener = page.locator('.sidebar-item', { hasText: 'Settings' })
    await opener.focus()
    await opener.press('Enter')
    await expect(panel(page)).toBeVisible()
    await expect(page.locator('.app')).toHaveAttribute('inert', '')
    // Focus is inside, and Tab can't leave the panel.
    for (let i = 0; i < 30; i++) {
      await page.keyboard.press('Tab')
      expect(await page.evaluate(() => !!document.activeElement?.closest('.settings-overlay-panel'))).toBe(true)
    }
    await page.keyboard.press('Shift+Tab')
    expect(await page.evaluate(() => !!document.activeElement?.closest('.settings-overlay-panel'))).toBe(true)
    await page.keyboard.press('Escape')
    await expect(overlay(page)).toHaveCount(0)
    await expect(page.locator('.app')).not.toHaveAttribute('inert', '')
    await expect(opener).toBeFocused()
    await settled(page)
    await expect(page).toHaveScreenshot('settings-overlay-closed.png')
  })

  test('settings overlay: Back, the close button, the scrim and showMainWindow close it', async ({ page, platform }) => {
    await open(page, platform)
    const events = '/@fs/' + resolve(here, '../host/events.ts').replace(/\\/g, '/')
    // Back arrives as the menu's 'back' command (PLAN-android.md, "Back").
    await openSettings(page)
    await page.evaluate(async url => { const { emit } = await import(/* @vite-ignore */ url) as typeof import('../host/events'); emit('menu', 'back') }, events)
    await expect(overlay(page)).toHaveCount(0)
    await openSettings(page)
    await panel(page).getByRole('button', { name: 'Close settings' }).click()
    await expect(overlay(page)).toHaveCount(0)
    await openSettings(page)
    await page.mouse.click(20, 20)
    await expect(overlay(page)).toHaveCount(0)
    await openSettings(page)
    await page.evaluate(() => window.vela.showMainWindow())
    await expect(overlay(page)).toHaveCount(0)
    // With nothing open, close does nothing and Back goes on to the page.
    await page.evaluate(() => window.vela.window.close())
    await expect(page.locator('.app')).toBeVisible()
  })

  test('settings overlay: a confirmation opens over it and Back closes the confirmation first', async ({ page, platform }) => {
    await open(page, platform)
    await openSettings(page)
    await panel(page).locator('.prefs-nav-item', { hasText: /^Data$/ }).click()
    await panel(page).getByRole('button', { name: 'Clear…' }).first().click()
    const dialog = page.getByRole('alertdialog')
    await expect(dialog).toHaveCount(1)
    await settled(page)
    await expect(page).toHaveScreenshot('settings-overlay-confirm.png')
    const events = '/@fs/' + resolve(here, '../host/events.ts').replace(/\\/g, '/')
    await page.evaluate(async url => { const { emit } = await import(/* @vite-ignore */ url) as typeof import('../host/events'); emit('menu', 'back') }, events)
    await expect(dialog).toHaveCount(0)
    await expect(panel(page)).toBeVisible()
  })

  test('settings overlay fills a small window', async ({ page, platform }) => {
    await page.setViewportSize({ width: 800, height: 600 })
    await open(page, platform)
    await openSettings(page)
    await settled(page)
    expect(await panel(page).boundingBox()).toEqual({ x: 0, y: 0, width: 800, height: 600 })
    await expect(page).toHaveScreenshot('settings-overlay-small.png')
  })
})
