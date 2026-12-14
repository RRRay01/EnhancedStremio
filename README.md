# Stremio Enhanced (Custom Local Edition)

A transparent, security-first desktop wrapper for Stremio Web built with **CastLabs Electron** (native H.264/HEVC/AAC codecs), featuring:

* **Accurate `<1s` Local Playback Tracking:** Detects the active media (`imdbId`, `kitsuId`, `malId`, season, episode, title) and exact `<video>` timestamp every `250ms`.
* **Skip Intro / Recap / Outro / Post-Credits Overlay:** Queries **IntroDB** (`api.introdb.app`) and **AniSkip** (`api.aniskip.com` + `arm.haglund.dev`) from the Electron Main Process (no CORS/CSP hacks), renders a fullscreen-safe Shadow DOM Skip button with configurable hotkey, optional auto-skip countdown, and an **Undo** toast.
* **Opt-In Local Plugin & CSS Theme Manager:** Drop `.js` plugins or `.css` themes into the local extensions folder, review source code in-app before enabling, and live hot-reload CSS themes without restarting.

## Quick Start

```powershell
npm install
npm run dev
```

* Press **`Ctrl + Shift + E`** (or click the **Enhanced** badge in the top-right) to open the Enhanced Panel.
* Press **`F12`** or **`Ctrl + Shift + I`** to toggle DevTools.
* For torrent streams, keep the official **Stremio Service** (or Stremio Desktop) running in the background on `http://127.0.0.1:11470`.

## Scripts

```powershell
npm run typecheck   # TypeScript strict type-checking
npm test            # Run Vitest unit tests
npm run build       # Bundle dist/main.cjs, dist/preload.cjs, dist/renderer.iife.js
npm run dev         # Build and launch CastLabs Electron
npm run dist        # Build Windows Setup .exe installer in release/
npm run publish     # Build and publish directly to GitHub Releases (requires GH_TOKEN)
```

## Publishing a New Auto-Update Release on GitHub

Push a version tag and GitHub Actions (`.github/workflows/release.yml`) will build and publish `Stremio-Enhanced-Setup-<version>.exe`, `.blockmap`, and `latest.yml` automatically:

```powershell
npm version patch
git push origin main --follow-tags
```

Installed apps automatically detect the new release on startup and display an **Update Available → Update & Relaunch** popup on the main menu.

## Plugin SDK (`window.stremioEnhanced`)

Local `.js` files placed in your Plugins folder start **disabled by default**. Once reviewed and enabled, plugins run in a CSP-safe wrapper with `window.stremioEnhanced` and an optional `onCleanup(fn)` callback:

```js
/**
 * @name My Custom Plugin
 * @description Logs live playback timestamps every ~250ms.
 * @version 1.0.0
 * @author You
 */
const unsub = stremioEnhanced.playback.on('timeupdate', (state) => {
  if (state.isPlayerRoute && state.media) {
    console.log(state.media.title, state.currentTime.toFixed(2), '/', state.duration.toFixed(2));
  }
});

onCleanup(() => {
  unsub();
});
```

Available API:
* `stremioEnhanced.playback.getState()` — current `{ isPlayerRoute, playing, paused, currentTime, duration, media, segments, activeSegment }`
* `stremioEnhanced.playback.on('timeupdate' | 'media' | 'segment' | 'state', cb)` — returns unsubscribe function
* `stremioEnhanced.playback.seek(seconds)` — seeks the active video player
* `stremioEnhanced.library.getSnapshot()` — synced `{ source, user, watching, watchlist, watched, addons, totalItems }`
* `stremioEnhanced.library.sync()` — triggers a fresh Stremio Cloud / local sync
* `stremioEnhanced.library.on('sync', cb)` — fires when library or continue-watching data refreshes
* `stremioEnhanced.ui.toast(message, durationMs?)` — displays a sleek overlay toast
* `stremioEnhanced.storage.get(pluginId, key)` / `.set(pluginId, key, value)` — persistent per-plugin JSON storage
