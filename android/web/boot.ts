// Android entry. Installs window.vela before the renderer's first module runs (ES modules evaluate in import order),
// then starts the unchanged desktop renderer.
import { SplashScreen } from '@capacitor/splash-screen'
import { createAndroidHost } from '../host'
import { installTouch } from './touch'
import { loadDeviceInfo } from '../host/native/device'
import { initFs } from '../host/shims/fs'
import '@/styles/android.css'
// The desktop main-process code the host reuses reads its saved files and the device's details synchronously, so
// both are loaded before anything can ask (build/nodeShims.ts).
await Promise.all([initFs(), loadDeviceInfo()])
window.vela = createAndroidHost(__VELA_VERSION__)
installTouch()
await import('@/main')
// Hold the black splash until the UI has drawn, so the first thing seen is the app, never an empty WebView. The
// bundled fonts are font-display: block, so the text of that first frame waits for them; they come from the APK
// and load in a frame or two, but hiding the splash before then would show a page with no words on it.
requestAnimationFrame(() => requestAnimationFrame(() => {
  void document.fonts.ready.then(() => SplashScreen.hide({ fadeOutDuration: 200 }))
}))
