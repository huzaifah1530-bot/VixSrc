// vela:// title links on Android: VelaSystem's deepLink event reaches the page as `open-tmdb-id` through
// host/events.ts (host/system.ts), and the page opens that title's details, as desktop does for a link it's
// launched with. An id that is neither a movie nor a show gets desktop's "Couldn’t open that link".
//
// Android projects only: desktop sends the same channel from Electron's main process.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test as base, expect, type Page } from '@playwright/test'
const here = dirname(fileURLToPath(import.meta.url))
const images = resolve(here, '.cache/img')
const NOW = new Date('2026-12-27T19:30:00Z')
const test = base.extend<{ platform: string }>({ platform: ['win32', { option: true }] })
async function open(page: Page, platform: string) {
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
  await page.goto(`/index.html?platform=${platform}`)
  await expect(page.locator('button.poster').first()).toBeVisible()
}
/** What host/system.ts does when VelaSystem reports a title link and the page is listening. */
async function emit(page: Page, channel: string, payload: unknown) {
  const events = '/@fs/' + resolve(here, '../host/events.ts').replace(/\\/g, '/')
  await page.evaluate(async ([url, ch, p]) => {
    const mod = await import(/* @vite-ignore */ url as string) as typeof import('../host/events')
    if (mod.listenerCount(ch as string) === 0) throw new Error(`Nothing listens on ${ch}`)
    mod.emit(ch as string, p)
  }, [events, channel, payload] as const)
}
test.describe('deep links', () => {
  test.beforeEach(({ platform }) => test.skip(platform !== 'android', 'Desktop sends this from its main process'))
  test('a title link opens the details page', async ({ page, platform }) => {
    await open(page, platform)
    await emit(page, 'open-tmdb-id', '603')
    await expect(page.locator('.toolbar-title')).toHaveText('The Matrix')
    await expect(page.getByRole('button', { name: /^(Play|Resume)/ }).first()).toBeVisible()
    // It's a page pushed on Home, so Back returns there.
    await expect(page.getByRole('button', { name: 'Back', exact: true })).toBeEnabled()
  })
  test('a show link opens the show', async ({ page, platform }) => {
    await open(page, platform)
    // TMDB ids are per type: 1399 is no movie, so the page falls through to the show.
    await emit(page, 'open-tmdb-id', '1399')
    await expect(page.locator('.toolbar-title')).toHaveText('Game of Thrones')
    await expect(page.getByRole('button', { name: 'Back', exact: true })).toBeEnabled()
    // (Its episodes aren't checked: the fixtures hold only season 3, which screens.spec.ts resumes in.)
  })
  test('an id that is no title says so', async ({ page, platform }) => {
    await open(page, platform)
    await emit(page, 'open-tmdb-id', '999999999')
    await expect(page.getByText('Couldn’t open that link')).toBeVisible()
  })
})
