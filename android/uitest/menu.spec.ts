// The toolbar's More menu on Android (android/host/menu.ts): desktop's app menu (main/index.ts buildMenu), drawn with
// the page's own context menu because Android has no native one. Checks every row against desktop's, shoots the menu
// and a submenu, runs a command through runCommand, and closes the menu with Escape, Back and a second press on More.
//
// Android projects only: on desktop Electron pops a native menu, which a screenshot of the page can't show.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test as base, expect, type Page } from '@playwright/test'
const here = dirname(fileURLToPath(import.meta.url))
const images = resolve(here, '.cache/img')
const NOW = new Date('2026-12-27T19:30:00Z')
const test = base.extend<{ platform: string }>({ platform: ['win32', { option: true }] })
const fsUrl = (file: string) => '/@fs/' + resolve(here, file).replace(/\\/g, '/')

/** Desktop's menu, row for row, without "Quit Vela" (see android/host/menu.ts). A leading "|" is a line above. */
const rows: Record<string, string[]> = {
  Vela: ['About Vela', 'Check for updates…', '|Settings… Ctrl+,'],
  File: ['Join a watch party… Ctrl+J', '|Export backup… Ctrl+E', 'Import backup… Ctrl+O'],
  View: ['Home Ctrl+1', 'Anime Ctrl+2', 'Favourites Ctrl+3', 'Downloads Ctrl+4', '|Search Ctrl+F', 'Show or hide sidebar Ctrl+\\', 'Refresh Ctrl+R', '|Back Alt+Left', 'Forward Alt+Right'],
  Playback: ['Play or pause Space', 'Full screen F'],
}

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
  // The harness builds window.vela from createAndroidHost; until android/host/index.ts takes popupMenu from
  // host/menu.ts (and Settings from host/settings.ts), put them in here, from the modules the APK uses.
  await page.evaluate(async ([menuUrl, settingsUrl]) => {
    const { createMenu } = await import(/* @vite-ignore */ menuUrl) as typeof import('../host/menu')
    const { createSettingsHost } = await import(/* @vite-ignore */ settingsUrl) as typeof import('../host/settings')
    const settings = createSettingsHost()
    Object.assign(window.vela.window, settings.window, createMenu())
    window.vela.showMainWindow = settings.showMainWindow
  }, [fsUrl('../host/menu.ts'), fsUrl('../host/settings.ts')])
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
const more = (page: Page) => page.locator('.toolbar').getByRole('button', { name: 'More', exact: true })
const menus = (page: Page) => page.locator('.context-menu')
/** A menu's rows as the spec writes them: "|" for a line above, then the label and the shortcut text as shown. */
async function shown(page: Page, index: number) {
  return menus(page).nth(index).locator(':scope > div').evaluateAll(divs => divs.map(d => {
    const b = d.querySelector('button')!
    const shortcut = b.querySelector<HTMLElement>('.menu-shortcut')
    const label = [b.childNodes[0]?.textContent ?? '', shortcut?.checkVisibility() ? shortcut.textContent : ''].filter(Boolean).join(' ')
    return (d.querySelector('.menu-sep') ? '|' : '') + label
  }))
}

test.describe('the More menu', () => {
  test.beforeEach(({ platform }) => test.skip(platform !== 'android', 'Electron pops a native menu on desktop'))

  test('more menu: every row, under the button', async ({ page, platform }) => {
    await open(page, platform)
    await more(page).click()
    await expect(menus(page)).toHaveCount(1)
    expect(await shown(page, 0)).toEqual(Object.keys(rows))
    await settled(page)
    // Under the button, inside the window.
    const button = (await more(page).boundingBox())!, box = (await menus(page).boundingBox())!
    expect(box.y).toBe(Math.round(button.y + button.height + 6))
    expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width)
    await expect(page).toHaveScreenshot('menu-open.png')
    for (const name of Object.keys(rows)) {
      await menus(page).first().getByRole('menuitem', { name: new RegExp(`^${name}`) }).click()
      await expect(menus(page)).toHaveCount(2)
      expect(await shown(page, 1)).toEqual(rows[name])
      if (name === 'View') {
        await settled(page)
        await expect(page).toHaveScreenshot('menu-view.png')
      }
    }
    // A second tap on the open submenu's row closes just the submenu.
    await menus(page).first().getByRole('menuitem', { name: /^Playback/ }).click()
    await expect(menus(page)).toHaveCount(1)
  })

  test('more menu: Settings… opens the overlay', async ({ page, platform }) => {
    await open(page, platform)
    await more(page).click()
    await menus(page).getByRole('menuitem', { name: /^Vela/ }).click()
    await menus(page).nth(1).getByRole('menuitem', { name: /^Settings…/ }).click()
    await expect(menus(page)).toHaveCount(0)
    await expect(page.locator('.settings-overlay-panel')).toBeVisible()
  })

  test('more menu: View › Favourites goes to Favourites', async ({ page, platform }) => {
    await open(page, platform)
    await more(page).click()
    await menus(page).getByRole('menuitem', { name: /^View/ }).click()
    await menus(page).nth(1).getByRole('menuitem', { name: /^Favourites/ }).click()
    await expect(menus(page)).toHaveCount(0)
    await expect(page.locator('.sidebar-item.is-active')).toContainText('Favourites')
  })

  test('more menu: Escape, Back and a second press on More close it', async ({ page, platform }) => {
    await open(page, platform)
    // Escape closes a submenu first, then the menu, and gives focus back to More.
    await more(page).click()
    await menus(page).getByRole('menuitem', { name: /^File/ }).click()
    await expect(menus(page)).toHaveCount(2)
    await menus(page).nth(1).getByRole('menuitem').first().focus()
    await page.keyboard.press('Escape')
    await expect(menus(page)).toHaveCount(1)
    await page.keyboard.press('Escape')
    await expect(menus(page)).toHaveCount(0)
    await expect(more(page)).toBeFocused()
    // Back (the menu's 'back' command, as Android's back button arrives) closes the menu and stays on the page.
    await page.locator('.sidebar-item', { hasText: 'Favourites' }).click()
    await more(page).click()
    await expect(menus(page)).toHaveCount(1)
    await page.evaluate(async url => { const { emit } = await import(/* @vite-ignore */ url) as typeof import('../host/events'); emit('menu', 'back') }, fsUrl('../host/events.ts'))
    await expect(menus(page)).toHaveCount(0)
    await expect(page.locator('.sidebar-item.is-active')).toContainText('Favourites')
    // A press on More while the menu is open closes it, as a native menu's button does, and doesn't open it again.
    await more(page).click()
    await expect(menus(page)).toHaveCount(1)
    await more(page).click()
    await expect(menus(page)).toHaveCount(0)
    await more(page).click()
    await expect(menus(page)).toHaveCount(1)
    // Keyboard: arrows move through the rows, Right opens a submenu and Left closes it.
    await page.keyboard.press('ArrowDown')
    await expect(menus(page).getByRole('menuitem', { name: /^File/ })).toBeFocused()
    await page.keyboard.press('ArrowRight')
    await expect(menus(page).nth(1).getByRole('menuitem', { name: /^Join a watch party…/ })).toBeFocused()
    await page.keyboard.press('ArrowLeft')
    await expect(menus(page)).toHaveCount(1)
    await expect(menus(page).getByRole('menuitem', { name: /^File/ })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(menus(page)).toHaveCount(0)
  })

  test.describe('by touch', () => {
    test.use({ hasTouch: true, isMobile: true })
    test('more menu by touch: no shortcut text, a tap runs a row', async ({ page, platform }) => {
      await open(page, platform)
      await more(page).tap()
      await menus(page).getByRole('menuitem', { name: /^View/ }).tap()
      await expect(menus(page)).toHaveCount(2)
      // A finger can't use Ctrl+1; the rows show their labels alone (android.css).
      await expect(menus(page).nth(1).locator('.menu-shortcut').first()).toBeHidden()
      expect(await shown(page, 1)).toEqual(rows.View.map(r => r.replace(/ (Ctrl|Alt)\+.*$| Space$| F$/, '')))
      await menus(page).nth(1).getByRole('menuitem', { name: /^Downloads/ }).tap()
      await expect(menus(page)).toHaveCount(0)
      await expect(page.locator('.sidebar-item.is-active')).toContainText('Downloads')
    })
  })
})
