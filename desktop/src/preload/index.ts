import { contextBridge, ipcRenderer } from 'electron'
import type { VelaApi } from '@shared/types'
import type { AccountApi } from '@shared/account'

const api: VelaApi & { account: AccountApi } = {
  account: {
    status: () => ipcRenderer.invoke('account:status'),
    call: (action, body) => ipcRenderer.invoke('account:call', action, body)
  },
  platform: process.platform,
  version: process.argv.find(a => a.startsWith('--vela-version='))?.split('=')[1] ?? '',
  tmdb: (path, params, credential) => ipcRenderer.invoke('tmdb', path, params, credential),
  tvmaze: {
    episodes: imdbId => ipcRenderer.invoke('tvmaze:episodes', imdbId)
  },
  resolveStreams: url => ipcRenderer.invoke('resolve-streams', url),
  debrid: {
    status: () => ipcRenderer.invoke('debrid:status'),
    setToken: token => ipcRenderer.invoke('debrid:set-token', token),
    clear: () => ipcRenderer.invoke('debrid:clear'),
    setTunnel: (address, password) => ipcRenderer.invoke('debrid:set-tunnel', address, password)
  },
  offline: {
    list: () => ipcRenderer.invoke('offline:list'),
    candidates: (imdbId, season, episode) => ipcRenderer.invoke('offline:candidates', imdbId, season, episode),
    captions: (setup, sourceId) => ipcRenderer.invoke('offline:captions', setup, sourceId),
    start: req => ipcRenderer.invoke('offline:start', req),
    startStream: req => ipcRenderer.invoke('offline:start-stream', req),
    more: (baseId, episodes) => ipcRenderer.invoke('offline:more', baseId, episodes),
    remove: id => ipcRenderer.invoke('offline:remove', id),
    pause: id => ipcRenderer.send('offline:pause', id),
    resume: id => ipcRenderer.send('offline:resume', id),
    play: id => ipcRenderer.invoke('offline:play', id)
  },
  torrentio: {
    streams: (imdbId, season, episode) => ipcRenderer.invoke('torrentio:streams', imdbId, season, episode),
    resolve: (id, resumeKey) => ipcRenderer.invoke('torrentio:resolve', id, resumeKey),
    release: keepFiles => ipcRenderer.send('torrentio:release', keepFiles)
  },
  resumeCache: {
    begin: (key, url, headers, position, source) => ipcRenderer.invoke('resume:begin', key, url, headers, position, source),
    beginFile: (key, url, headers, position, format) => ipcRenderer.invoke('resume:begin-file', key, url, headers, position, format),
    instant: (key, position) => ipcRenderer.invoke('resume:instant', key, position),
    status: id => ipcRenderer.invoke('resume:status', id),
    attach: (id, url, headers, source) => ipcRenderer.send('resume:attach', id, url, headers, source),
    note: (id, position, bufferedTo) => ipcRenderer.send('resume:note', id, position, bufferedTo),
    finish: (id, position, duration) => ipcRenderer.send('resume:finish', id, position, duration),
    discard: id => ipcRenderer.send('resume:discard', id),
    remove: key => ipcRenderer.send('resume:remove', key),
    removePrefix: prefix => ipcRenderer.send('resume:remove-prefix', prefix),
    describe: (key, title, art) => ipcRenderer.send('resume:describe', key, title, art),
    list: () => ipcRenderer.invoke('resume:list'),
    delete: key => ipcRenderer.invoke('resume:delete', key),
    clear: () => ipcRenderer.invoke('resume:clear')
  },
  subtitles: {
    thirdParty: query => ipcRenderer.invoke('subtitles:third-party', query)
  },
  subdl: {
    status: () => ipcRenderer.invoke('subdl:status'),
    setKey: key => ipcRenderer.invoke('subdl:set-key', key),
    clear: () => ipcRenderer.invoke('subdl:clear')
  },
  anime: {
    list: (base, path) => ipcRenderer.invoke('anime:list', base, path),
    search: (base, q) => ipcRenderer.invoke('anime:search', base, q),
    details: (base, slug) => ipcRenderer.invoke('anime:details', base, slug),
    findSlug: (base, title) => ipcRenderer.invoke('anime:find-slug', base, title),
    streams: (base, ids) => ipcRenderer.invoke('anime:streams', base, ids)
  },
  skip: {
    tv: (tmdbId, imdbId, season, episode, duration, title, year) => ipcRenderer.invoke('skip:tv', tmdbId, imdbId, season, episode, duration, title, year),
    movie: (imdbId, duration, title, year) => ipcRenderer.invoke('skip:movie', imdbId, duration, title, year),
    anime: (identity, episode, duration, credential) => ipcRenderer.invoke('skip:anime', identity, episode, duration, credential)
  },
  segments: {
    available: () => ipcRenderer.invoke('segments:available'),
    read: req => ipcRenderer.invoke('segments:read', req),
    cancel: id => ipcRenderer.send('segments:cancel', id)
  },
  fetchText: (url, headers) => ipcRenderer.invoke('fetch-text', url, headers),
  checkServer: url => ipcRenderer.invoke('check-server', url),
  setPlaybackHeaders: h => ipcRenderer.invoke('playback-headers', h),
  captions: {
    systemStyle: () => ipcRenderer.invoke('captions:system-style'),
    openSettings: () => ipcRenderer.send('captions:open-settings')
  },
  window: {
    minimize: () => ipcRenderer.send('win:minimize'),
    toggleMaximize: () => ipcRenderer.send('win:toggle-maximize'),
    close: () => ipcRenderer.send('win:close'),
    setFullScreen: on => ipcRenderer.send('win:fullscreen', on),
    setPlaybackActive: on => ipcRenderer.send('win:playback', on),
    isMaximized: () => ipcRenderer.invoke('win:is-maximized'),
    openSettings: () => ipcRenderer.send('win:open-settings'),
    popupMenu: (x, y) => ipcRenderer.send('win:popup-menu', x, y)
  },
  updater: {
    check: () => ipcRenderer.invoke('update:check'),
    apply: (url, page) => ipcRenderer.invoke('update:apply', url, page)
  },
  saveFile: (name, contents) => ipcRenderer.invoke('save-file', name, contents),
  openFile: () => ipcRenderer.invoke('open-file'),
  openExternal: url => ipcRenderer.send('open-external', url),
  link: {
    status: () => ipcRenderer.invoke('link:status'),
    startPairing: () => ipcRenderer.invoke('link:start-pairing'),
    cancelPairing: () => ipcRenderer.send('link:cancel-pairing'),
    disconnect: d => ipcRenderer.send('link:disconnect', d),
    forget: d => ipcRenderer.send('link:forget', d),
    update: (d, patch) => ipcRenderer.send('link:update', d, patch),
    send: (d, msg) => ipcRenderer.send('link:send', d, msg),
    action: (a, d) => ipcRenderer.send('link:action', a, d)
  },
  embed: {
    state: () => ipcRenderer.invoke('embed:state'),
    control: (a, v) => ipcRenderer.invoke('embed:control', a, v ?? 0)
  },
  showMainWindow: () => ipcRenderer.send('win:show-main'),
  pendingParty: () => ipcRenderer.invoke('party:pending'),
  on: ((channel: string, cb: (v: unknown) => void) => {
    const allowed = ['open-party', 'open-tmdb-id', 'menu', 'update-check-result', 'update-download-progress', 'embed-sniffed', 'maximized', 'link', 'offline-changed']
    if (!allowed.includes(channel)) return () => {}
    const listener = (_e: unknown, v: unknown) => cb(v)
    ipcRenderer.on(channel, listener)
    return () => ipcRenderer.removeListener(channel, listener)
  }) as VelaApi['on']
}

contextBridge.exposeInMainWorld('vela', api)
