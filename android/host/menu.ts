// The app menu behind the toolbar's More button. Desktop builds it in main/index.ts (buildMenu) and Electron pops it
// as a native menu at window.popupMenu(x, y). Android has no native menu for a web page, so the page draws this one with
// its own context menu (components/Media.tsx, ContextMenuHost), which is what a long press on a poster opens. Every row
// sends the same MenuCommand on the same `menu` channel as desktop's send(), so App.tsx's runCommand does the rest.
//
// The rows, their order, labels, separators and shortcut text are desktop's, with one left out:
// - "Quit Vela" (Ctrl+Q) and the line above it. An Android app doesn't quit itself: Back at Home or the recent apps
//   screen does that, and the nearest call VelaSystem has (minimize, going to the background) isn't quitting.
// The shortcut text is kept; the page shows it only when a mouse or trackpad is attached (DESIGN.md, Android), since
// a finger can't use it and a keyboard case usually comes with a trackpad.
import type { AppMenuItem, MenuCommand } from '@shared/types'
import type { AndroidHost } from './index'
import { emit } from './events'

const item = (label: string, cmd: MenuCommand, shortcut?: string): AppMenuItem => ({ label, shortcut, select: () => emit('menu', cmd) })
const after = (row: AppMenuItem): AppMenuItem => ({ ...row, separator: true })

/** main/index.ts buildMenu(), row for row. */
export const APP_MENU: readonly AppMenuItem[] = [
  { label: 'Vela', submenu: [item('About Vela', 'about'), item('Check for updates…', 'check-updates'), after(item('Settings…', 'settings', 'Ctrl+,'))] },
  { label: 'File', submenu: [item('Join a watch party…', 'join-party', 'Ctrl+J'), after(item('Export backup…', 'export', 'Ctrl+E')), item('Import backup…', 'import', 'Ctrl+O')] },
  { label: 'View', submenu: [
    item('Home', 'home', 'Ctrl+1'), item('Anime', 'anime', 'Ctrl+2'), item('Favourites', 'favorites', 'Ctrl+3'), item('Downloads', 'downloads', 'Ctrl+4'),
    after(item('Search', 'search', 'Ctrl+F')), item('Show or hide sidebar', 'toggle-sidebar', 'Ctrl+\\'), item('Refresh', 'refresh', 'Ctrl+R'),
    after(item('Back', 'back', 'Alt+Left')), item('Forward', 'forward', 'Alt+Right'),
  ] },
  { label: 'Playback', submenu: [item('Play or pause', 'play-pause', 'Space'), item('Full screen', 'fullscreen', 'F')] },
]

export function createMenu(): Pick<AndroidHost['window'], 'popupMenu'> {
  return {
    // Electron rounds the point too (win:popup-menu).
    popupMenu: (x, y) => emit('app-menu', { x: Math.round(x), y: Math.round(y), items: APP_MENU }),
  }
}
