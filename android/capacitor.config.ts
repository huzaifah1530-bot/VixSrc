import type { CapacitorConfig } from '@capacitor/cli'

const config: CapacitorConfig = {
  appId: 'com.vela.app',
  appName: 'Vela',
  webDir: 'dist',
  backgroundColor: '#000000',
  // The page's origin. Favourites, watch history and settings live in this origin's localStorage, so these two
  // values must never change once an APK has been installed anywhere: a new origin starts with nothing.
  server: { androidScheme: 'https', hostname: 'localhost' },
  android: {
    path: 'native',
    backgroundColor: '#000000',
  },
  plugins: {
    // Edge to edge with light status and navigation bar icons over Vela's black. The insets reach CSS as
    // --safe-area-inset-* on every WebView, including the ones before Chromium 140 whose env() values are wrong
    // (android/styles/android.css reads them).
    SystemBars: {
      insetsHandling: 'css',
      initialViewportFitValueHint: 'cover',
      style: 'DARK',
    },
    // Plain black, as on iOS (Views/Launch/LaunchView.swift). boot.ts hides it once the UI has drawn its first
    // frame; the duration is only a safety net if the page never gets that far.
    SplashScreen: {
      launchAutoHide: true,
      launchShowDuration: 4000,
      backgroundColor: '#000000',
      showSpinner: false,
    },
  },
}

export default config
