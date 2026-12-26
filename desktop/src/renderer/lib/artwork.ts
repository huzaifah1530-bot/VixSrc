// Artwork beyond posters and backdrops: a title's logo (the stylised name
// streaming apps put over the picture) and the softened, blurred copy of a
// backdrop that tints the page behind it (DESIGN.md, section 3, "Depth").
import { useEffect, useState } from 'react'
import { create } from 'zustand'
import type { MediaItem } from '@shared/types'
import { imageUrl, isAnimeCatalog, tmdb } from './tmdb'

// ── Title logos ──────────────────────────────────────────────────────
interface RawLogo { file_path: string; iso_639_1: string | null; vote_average: number; aspect_ratio: number }

/** Logo URLs already looked up (null: the title has none worth showing). */
const logos = new Map<string, Promise<string | null>>()

/**
 * Loads a logo and checks it can be read on a dark picture: logos drawn in black or very dark colours vanish
 * there, so those fall back to the title in text.
 */
function readable(src: string): Promise<boolean> {
  return new Promise(resolve => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.decoding = 'async'
    img.onload = () => {
      try {
        const w = 64, h = Math.max(1, Math.round(64 / (img.naturalWidth / img.naturalHeight || 1)))
        const c = document.createElement('canvas')
        c.width = w; c.height = h
        const ctx = c.getContext('2d', { willReadFrequently: true })
        if (!ctx) { resolve(true); return }
        ctx.drawImage(img, 0, 0, w, h)
        const px = ctx.getImageData(0, 0, w, h).data
        let sum = 0, n = 0
        for (let i = 0; i < px.length; i += 4) {
          if (px[i + 3] < 128) continue
          sum += (0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]) / 255
          n++
        }
        resolve(n > 0 && sum / n > 0.32)
      } catch { resolve(true) }
    }
    img.onerror = () => resolve(false)
    img.src = src
  })
}

/** The title's English (or language-free) logo, wide enough to sit on one or two lines; null when there isn't one. */
export function titleLogo(item: Pick<MediaItem, 'type' | 'tmdbId'>): Promise<string | null> {
  const key = `${item.type}:${item.tmdbId}`
  let hit = logos.get(key)
  if (!hit) {
    hit = (async () => {
      if (item.tmdbId.includes(':')) return null // anime catalogue entries aren't TMDB titles
      try {
        const r = await tmdb<{ logos?: RawLogo[] }>(`/${item.type}/${item.tmdbId}/images`, { include_image_language: 'en,null', language: 'en' })
        const pick = (r.logos ?? [])
          .filter(l => (l.iso_639_1 === 'en' || l.iso_639_1 == null) && l.aspect_ratio >= 1.2)
          .sort((a, b) => (a.iso_639_1 === b.iso_639_1 ? 0 : a.iso_639_1 === 'en' ? -1 : 1) || b.vote_average - a.vote_average)[0]
        if (!pick) return null
        const src = imageUrl(pick.file_path, 'w500')
        return (await readable(src)) ? src : null
      } catch { return null }
    })()
    logos.set(key, hit)
  }
  return hit
}

/** The logo for a title once it's known and loaded (null until then, and when there's none). */
export function useTitleLogo(item: MediaItem | null | undefined): string | null {
  const [logo, setLogo] = useState<{ key: string; src: string | null } | null>(null)
  const key = item ? `${item.type}:${item.tmdbId}` : ''
  useEffect(() => {
    if (!item || isAnimeCatalog(item)) return
    let live = true
    titleLogo(item).then(src => { if (live) setLogo({ key, src }) })
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  return logo?.key === key ? logo.src : null
}

// ── The ambient backdrop ──────────────────────────────────────────────
/** The picture the page is tinted by (behind the toolbar and the content). One page sets it at a time. */
export const useAmbient = create<{ src: string | null; owner: number }>(() => ({ src: null, owner: 0 }))
let owners = 0

/** Tints the page with this picture while the calling component is on screen. */
export function useAmbientImage(path: string | null | undefined) {
  const src = path ? imageUrl(path, 'w300') : null
  useEffect(() => {
    const me = ++owners
    useAmbient.setState({ src, owner: me })
    return () => { if (useAmbient.getState().owner === me) useAmbient.setState({ src: null, owner: 0 }) }
  }, [src])
}

/**
 * Paints a small, already blurred copy of the picture onto a canvas. Scaled up by CSS it is a soft wash of the
 * picture's colours; because the blur is baked in, the page pays nothing for it while it scrolls.
 */
export function paintAmbient(canvas: HTMLCanvasElement, src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.decoding = 'async'
    img.onload = () => {
      const ctx = canvas.getContext('2d')
      if (!ctx) { reject(new Error('No canvas')); return }
      const { width: w, height: h } = canvas
      ctx.clearRect(0, 0, w, h)
      ctx.filter = 'blur(7px) saturate(150%)'
      // Drawn larger than the canvas so the blur has no soft, dark rim.
      const pad = 14
      ctx.drawImage(img, -pad, -pad, w + pad * 2, h + pad * 2)
      resolve()
    }
    img.onerror = () => reject(new Error('Image failed'))
    img.src = src
  })
}
