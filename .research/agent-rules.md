# Rules for every Phase 1 agent

You are one of several agents working at the same time in the same git worktree, `C:\VixScr-android` (branch
`feature/android-port`). The project ports Vela (an Electron desktop app in `desktop/`) to Android as one Capacitor APK
(`android/`). Read `PLAN-android.md` (at least Parts 1–4 and the parts named in your task), `AGENTS.md`, `DESIGN.md`,
and `.research/design-brief.md` (research on what makes an app look vibecoded, cheap, flat, lifeless or like a website,
with the fixes). Media work also reads `.research/media-pipeline.md`. The goal is a 1:1 replica of the desktop app's
features and behaviour: same constants, same error messages, same rules. No cut corners, no placeholders, no TODO stubs
left where the task asks for a feature.

## Hard rules
- Never `git commit`, `git push`, `git stash`, `git checkout`, `git reset`, tag, or create releases. The lead commits.
- Other agents are editing other files right now. Touch only the files your task owns or creates. Never revert, reformat
  or "fix" files you don't own. If you need a change in a file you don't own, describe it under "Wiring" in your report.
- Do not edit `ios/`, `desktop/src/main/`, `desktop/src/preload/`, `desktop/scripts/`, or any workflow except where your
  task says. Android reuses `desktop/src/main` files unchanged; Node-only parts are swapped at build time.
- `desktop/src/renderer/` is shared with Electron. Change it only when your task needs it, and never change what Electron
  does or draws: guard with `window.vela.platform === 'android'` or put rules in Android-only CSS. The screenshot harness
  (`cd android; npm run uitest`) must keep passing for the `win32-*` projects without `--update-snapshots`.
- Files only the lead edits (report wiring instead): `android/host/index.ts`, `android/native/app/src/main/java/com/vela/app/MainActivity.java`,
  `android/native/app/build.gradle`, `android/native/variables.gradle`, `android/package.json` (dependencies). Exceptions are
  listed in your task.
- Do not use the Android emulator or adb; the lead tests on the device after merging. You may compile and run JVM tests:
  `$env:ANDROID_HOME="$env:LOCALAPPDATA\Android\Sdk"` then in `android\native`: `.\gradlew.bat :app:compileDebugKotlin`
  or `.\gradlew.bat :app:testDebugUnitTest --tests '<your package>.*'`. Gradle may wait on a lock held by another agent;
  that is normal, wait. If a build fails only in another agent's files, say so and don't touch them.
- TypeScript: `cd android; npm run typecheck`. Errors in files you don't own are someone else's in-progress work; report
  only your own. If you need an npm package, you may `npm install --save-exact <pkg>` in `android/` only if your task
  allows it; otherwise list it under Wiring.
- Shell: Windows PowerShell 5.1. No `&&`. Read files with `-Encoding utf8`. Write files as UTF-8 without BOM.

## Conventions
- Kotlin, package `com.vela.app.<area>`. Capacitor plugin pattern: see `android/native/app/src/main/java/com/vela/app/media/VelaMediaPlugin.kt`.
  OkHttp 5.5.1 and kotlinx-coroutines 1.11.0 are already dependencies. Comments explain why, in plain English, like the
  existing code. Port desktop comments along with the code.
- Host code: create `android/host/<area>.ts` exporting a function that returns the parts of `AndroidHost`
  (`android/host/index.ts`) you implement, typed with `Pick<AndroidHost, ...>` or the nested member types. Call native
  plugins with `registerPlugin` from `@capacitor/core`. The lead wires it into `index.ts`.
- UI: follow `DESIGN.md` and the design brief. No new colours, radii, shadows or fonts outside the tokens; no emoji; no
  gradients on text; every state (loading, empty, error) designed; touch press states; nothing that looks like a website.

## Report (your final message)
1. Files created and changed, one line each.
2. Wiring the lead must do (host keys, plugin registration, gradle/npm dependencies with versions, manifest entries).
3. How you verified it (commands and results), and what you could not verify without a device.
4. Anything left undone or uncertain, plainly. Do not claim something works if you didn't check it.
