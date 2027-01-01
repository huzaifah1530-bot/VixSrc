// Screenshot harness (PLAN-android.md, Testing). Each project is one platform at one window size.
//
//   win32-*    what the Electron app draws on Windows. These are the reference: a commit that changes them changes
//              the desktop app.
//   android-*  the same renderer with android.css, as the APK draws it on a tablet or a large window.
//
// `npm run uitest` compares against the saved screenshots; `npm run uitest:update` saves new ones.
import { defineConfig } from '@playwright/test'

const sizes = [
  { name: '1920', width: 1920, height: 1080 },
  { name: '1280', width: 1280, height: 800 },
]
const platforms = ['win32', 'android'] as const
const narrow = [
  { width: 600, height: 960 },
  { width: 800, height: 1280 },
  { width: 1024, height: 600 },
  { width: 960, height: 480 },
]

export default defineConfig<{ platform: string }>({
  testDir: '.',
  testMatch: '*.spec.ts',
  outputDir: '.results',
  snapshotPathTemplate: '{testDir}/.screens/{projectName}/{arg}{ext}',
  fullyParallel: true,
  reporter: [['list']],
  timeout: 60_000,
  expect: {
    // The first test of a run waits for Vite to bundle the renderer, which takes longer than the 5 s default.
    timeout: 20_000,
    toHaveScreenshot: {
      // Text antialiasing differs by a pixel here and there between runs; a real change moves far more than this.
      maxDiffPixelRatio: 0.002,
      animations: 'allow',
      caret: 'hide',
    },
  },
  use: {
    baseURL: 'http://localhost:5199',
    colorScheme: 'dark',
    deviceScaleFactor: 1,
    locale: 'en-GB',
    timezoneId: 'Europe/London',
  },
  projects: [
    ...platforms.flatMap(platform => sizes.map(size => ({
      name: `${platform}-${size.name}`,
      testMatch: platform === 'android' ? ['screens.spec.ts', 'settings-overlay.spec.ts', 'menu.spec.ts', 'backup.spec.ts', 'deeplink.spec.ts'] : 'screens.spec.ts',
      use: { viewport: { width: size.width, height: size.height }, platform },
    }))),
    // android-narrow-*: Android windows the desktop layout must also fit, which Electron never draws (its minimum is
    // 960 × 600): a tablet upright, split screen, a short landscape window. Touch only, as on the device.
    ...narrow.map(size => ({
      name: `android-narrow-${size.width}x${size.height}`,
      testMatch: 'narrow.spec.ts',
      use: { viewport: size, platform: 'android', hasTouch: true, isMobile: true },
    })),
  ],
  webServer: {
    command: 'npx vite --config uitest/vite.config.ts',
    url: 'http://localhost:5199/index.html',
    reuseExistingServer: true,
    cwd: '..',
    // VELA_RECORD=1 fetches TMDB answers that have no fixture yet and saves them (vite.config.ts).
    env: { VELA_RECORD: process.env.VELA_RECORD ?? '' },
  },
})
