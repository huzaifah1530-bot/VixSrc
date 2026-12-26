// The soft wash of colour behind a page, taken from the picture the page is
// about (the featured title on Home, the title on a details page). It sits
// behind the toolbar and the content, fades from one picture to the next, and
// fades out on pages without one.
import { useEffect, useRef, useState } from 'react'
import { paintAmbient, useAmbient } from '@/lib/artwork'
import { cx } from '@/lib/format'

interface Layer { id: number; src: string; ready: boolean }

export function Ambient() {
  const src = useAmbient(s => s.src)
  const [layers, setLayers] = useState<Layer[]>([])
  const next = useRef(0)
  useEffect(() => {
    if (!src) return
    setLayers(ls => [...ls.filter(l => l.ready).slice(-1), { id: ++next.current, src, ready: false }])
  }, [src])
  const shown = [...layers].reverse().find(l => l.ready && l.src === src)
  return (
    <div className={cx('ambient', !src && 'is-off')} aria-hidden="true">
      {layers.map(l => (
        <AmbientLayer key={l.id} src={l.src} on={l === shown}
          onReady={() => setLayers(ls => ls.map(x => (x.id === l.id ? { ...x, ready: true } : x)))} />
      ))}
    </div>
  )
}

function AmbientLayer({ src, on, onReady }: { src: string; on: boolean; onReady: () => void }) {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const canvas = ref.current
    if (!canvas) return
    let live = true
    paintAmbient(canvas, src).then(() => { if (live) onReady() }, () => {})
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src])
  return <canvas ref={ref} className={cx('ambient-layer', on && 'is-on')} width={160} height={90} />
}
