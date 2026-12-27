// node uitest/compare.mjs [size]   (size: 1920 or 1280, default both)
// Compares each android-<size> screenshot with win32-<size> and prints how many pixels differ, with the bounding box
// of the differences. Writes a diff image (changed pixels red over a dimmed copy) to .results/compare/.
import { mkdirSync, readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'

const here = dirname(fileURLToPath(import.meta.url))
const sizes = process.argv[2] ? [process.argv[2]] : ['1920', '1280']
const out = resolve(here, '.results/compare')
mkdirSync(out, { recursive: true })
const browser = await chromium.launch()
const page = await browser.newPage()
for (const size of sizes) {
  const a = resolve(here, `.screens/win32-${size}`), b = resolve(here, `.screens/android-${size}`)
  if (!existsSync(a) || !existsSync(b)) continue
  for (const name of readdirSync(a).filter(n => n.endsWith('.png'))) {
    if (!existsSync(resolve(b, name))) { console.log(`${size} ${name}: missing on android`); continue }
    const url = f => 'data:image/png;base64,' + readFileSync(f).toString('base64')
    const r = await page.evaluate(async ([ua, ub]) => {
      const load = u => new Promise(ok => { const i = new Image(); i.onload = () => ok(i); i.src = u })
      const [ia, ib] = await Promise.all([load(ua), load(ub)])
      const w = Math.max(ia.width, ib.width), h = Math.max(ia.height, ib.height)
      const px = img => { const c = new OffscreenCanvas(w, h), g = c.getContext('2d'); g.drawImage(img, 0, 0); return g.getImageData(0, 0, w, h).data }
      const da = px(ia), db = px(ib)
      const c = new OffscreenCanvas(w, h), g = c.getContext('2d'), d = g.createImageData(w, h)
      let n = 0, x0 = w, y0 = h, x1 = -1, y1 = -1
      for (let i = 0; i < da.length; i += 4) {
        const diff = Math.abs(da[i] - db[i]) + Math.abs(da[i + 1] - db[i + 1]) + Math.abs(da[i + 2] - db[i + 2]) > 24
        if (diff) { n++; const p = i / 4, x = p % w, y = (p / w) | 0; x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y) }
        d.data[i] = diff ? 255 : da[i] / 4; d.data[i + 1] = diff ? 0 : da[i + 1] / 4; d.data[i + 2] = diff ? 0 : da[i + 2] / 4; d.data[i + 3] = 255
      }
      g.putImageData(d, 0, 0)
      const blob = await c.convertToBlob({ type: 'image/png' })
      const bytes = new Uint8Array(await blob.arrayBuffer())
      let s = ''; for (const x of bytes) s += String.fromCharCode(x)
      return { n, box: n ? [x0, y0, x1, y1] : null, png: btoa(s), sizes: [ia.width, ia.height, ib.width, ib.height] }
    }, [url(resolve(a, name)), url(resolve(b, name))])
    writeFileSync(resolve(out, `${size}-${name}`), Buffer.from(r.png, 'base64'))
    console.log(`${size} ${name.padEnd(26)} ${String(r.n).padStart(8)} px  ${r.box ? 'box ' + r.box.join(',') : ''}${r.sizes[0] !== r.sizes[2] || r.sizes[1] !== r.sizes[3] ? '  SIZE ' + r.sizes.join('x') : ''}`)
  }
}
await browser.close()
