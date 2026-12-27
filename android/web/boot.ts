// Android entry. Installs window.vela before the renderer's first module runs (ES modules evaluate in import order),
// then starts the unchanged desktop renderer.
import { SplashScreen } from '@capacitor/splash-screen'
import { createAndroidHost } from '../host'
import '@/styles/android.css'

window.vela = createAndroidHost(__VELA_VERSION__)

await import('@/main')

// Hold the black splash until the UI has drawn, so the first thing seen is the app, never an empty WebView.
requestAnimationFrame(() => requestAnimationFrame(() => { void SplashScreen.hide({ fadeOutDuration: 200 }) }))
