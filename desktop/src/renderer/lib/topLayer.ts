// Layers drawn over the main window that Back closes before it moves through pages (PLAN-android.md, "Back":
// Back closes the top sheet or menu, then pops the page). Desktop never registers one, so Back there is unchanged.
type Close = () => void
const layers: Close[] = []

/** Registers a layer on top of the others. Returns the function that takes it off again. */
export function pushTopLayer(close: Close): () => void {
  layers.push(close)
  return () => {
    const i = layers.lastIndexOf(close)
    if (i >= 0) layers.splice(i, 1)
  }
}

/** Closes the topmost layer. False when there is none, so Back goes on to the page. */
export function closeTopLayer(): boolean {
  const close = layers[layers.length - 1]
  if (!close) return false
  close()
  return true
}
