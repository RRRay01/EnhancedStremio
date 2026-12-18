import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import { DEFAULT_APP_SETTINGS } from '../src/shared/types';

const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0';
const ROOT_DIR = process.cwd();
const DIST_DIR = resolve(ROOT_DIR, 'dist');
const ASSETS_DIR = resolve(ROOT_DIR, 'assets');

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.ttf': 'font/ttf',
};

const INITIAL_SETTINGS_JSON = JSON.stringify(DEFAULT_APP_SETTINGS);
const PKG_VERSION: string = (() => {
  try {
    const raw = readFileSync(resolve(ROOT_DIR, 'package.json'), 'utf8');
    return (JSON.parse(raw) as { version?: string }).version || '1.5.0';
  } catch {
    return '1.5.0';
  }
})();

function renderPreviewHtml(): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Stremio Enhanced — UI Preview</title>
    <link rel="icon" type="image/png" href="/icon.png" />
    <style>
      *, *::before, *::after { box-sizing: border-box; }
      html, body {
        margin: 0;
        padding: 0;
        min-height: 100vh;
        background: #0c1f1c;
        color: #ffffff;
        font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
        -webkit-font-smoothing: antialiased;
      }
      .main-nav-bars-container-demo {
        position: relative;
        display: flex;
        min-height: 100vh;
        background:
          radial-gradient(circle at 18% 12%, rgba(45, 134, 108, 0.24), transparent 42%),
          radial-gradient(circle at 82% 88%, rgba(34, 118, 92, 0.28), transparent 46%),
          linear-gradient(160deg, #102a25 0%, #0b1e1b 52%, #081513 100%);
        transition: background 200ms ease;
      }
      .christmas-backdrop-demo {
        position: fixed;
        inset: 0;
        pointer-events: none;
        z-index: 1;
        background-image:
          radial-gradient(2px 2px at 14% 22%, rgba(255, 255, 255, 0.28), transparent),
          radial-gradient(2px 2px at 38% 18%, rgba(255, 255, 255, 0.22), transparent),
          radial-gradient(2.5px 2.5px at 66% 28%, rgba(255, 255, 255, 0.25), transparent),
          radial-gradient(2px 2px at 84% 16%, rgba(255, 255, 255, 0.3), transparent),
          radial-gradient(2px 2px at 26% 64%, rgba(255, 255, 255, 0.2), transparent),
          radial-gradient(2.5px 2.5px at 78% 72%, rgba(243, 201, 105, 0.28), transparent),
          radial-gradient(2px 2px at 91% 52%, rgba(255, 255, 255, 0.24), transparent);
      }
      :root[data-demo-theme="default"] body {
        background: #0c0b11;
      }
      :root[data-demo-theme="default"] .main-nav-bars-container-demo {
        background:
          radial-gradient(circle at 20% 10%, rgba(123, 91, 245, 0.16), transparent 42%),
          linear-gradient(160deg, #110f1b 0%, #0c0b11 60%, #09080d 100%);
      }
      :root[data-demo-theme="default"] .christmas-backdrop-demo {
        display: none;
      }
      .horizontal-nav-bar-demo {
        position: fixed;
        top: 0;
        left: 0;
        right: 0;
        height: 70px;
        background: transparent;
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 0 24px 0 24px;
        z-index: 30;
      }
      .top-brand-logo {
        width: 34px;
        height: 34px;
        border-radius: 10px;
        background: linear-gradient(135deg, #7b5bf5, #4f46e5);
        display: inline-flex;
        align-items: center;
        justify-content: center;
        color: #ffffff;
        font-weight: 800;
        font-size: 16px;
        flex-shrink: 0;
      }
      .top-search-pill {
        width: 336px;
        max-width: 44vw;
        height: 42px;
        border-radius: 9999px;
        background: rgba(255, 255, 255, 0.09);
        color: rgba(255, 255, 255, 0.56);
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 0 18px;
        font-size: 13.5px;
      }
      .top-right-actions {
        display: flex;
        align-items: center;
        gap: 14px;
      }
      .top-avatar {
        width: 32px;
        height: 32px;
        border-radius: 50%;
        background: rgba(255, 255, 255, 0.14);
        border: 2px solid #f3c969;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        font-size: 12px;
        font-weight: 700;
        color: #ffffff;
      }
      :root[data-demo-theme="default"] .top-avatar {
        border-color: #7b5bf5;
      }
      .vertical-nav-bar-demo {
        position: fixed;
        top: 70px;
        left: 0;
        bottom: 0;
        width: 82px;
        background: transparent;
        display: flex;
        flex-direction: column;
        align-items: center;
        padding: 8px 0 18px;
        gap: 6px;
        z-index: 20;
      }
      .nav-tab-button-demo {
        width: 62px;
        min-height: 58px;
        padding: 8px 4px;
        border-radius: 12px;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 4px;
        color: rgba(255, 255, 255, 0.56);
        text-decoration: none;
        font-size: 11px;
        font-weight: 500;
        transition: background 140ms ease, color 140ms ease;
      }
      .nav-tab-button-demo:hover {
        color: #ffffff;
        background: rgba(255, 255, 255, 0.08);
      }
      .nav-tab-button-demo.selected-demo {
        color: #f3c969;
        background: transparent;
      }
      :root[data-demo-theme="default"] .nav-tab-button-demo.selected-demo {
        color: #7b5bf5;
      }
      .nav-tab-button-demo.selected-demo:hover {
        background: rgba(255, 255, 255, 0.08);
      }
      .nav-tab-button-demo svg {
        width: 22px;
        height: 22px;
      }
      .nav-tab-label-demo {
        font-size: 11px;
        line-height: 1.15;
        opacity: 0;
        max-height: 0;
        overflow: hidden;
        transition: opacity 140ms ease, max-height 140ms ease;
      }
      .nav-tab-button-demo:hover .nav-tab-label-demo {
        opacity: 1;
        max-height: 16px;
      }
      .nav-content-container-demo {
        position: relative;
        z-index: 5;
        flex: 1;
        min-height: 100vh;
        margin-left: 82px;
        margin-top: 70px;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        padding: 40px 24px 120px;
        background: transparent;
      }
      .card {
        width: 100%;
        max-width: 680px;
        background: rgba(255, 255, 255, 0.065);
        border: none;
        border-radius: 16px;
        padding: 24px 26px;
      }
      h1 {
        margin: 0 0 6px;
        font-size: 22px;
        font-weight: 700;
        letter-spacing: -0.02em;
      }
      p {
        margin: 0 0 18px;
        font-size: 13.5px;
        line-height: 1.55;
        color: rgba(255, 255, 255, 0.65);
      }
      .section-label {
        font-size: 11px;
        font-weight: 700;
        letter-spacing: 0.07em;
        text-transform: uppercase;
        color: rgba(255, 255, 255, 0.45);
        margin: 18px 0 10px;
      }
      .btn-row {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
      }
      button {
        height: 36px;
        padding: 0 16px;
        border-radius: 9999px;
        border: none;
        background: rgba(255, 255, 255, 0.09);
        color: #ffffff;
        font-size: 12.5px;
        font-weight: 600;
        cursor: pointer;
        transition: background 140ms ease, filter 140ms ease;
      }
      button:hover {
        background: rgba(255, 255, 255, 0.15);
      }
      button.primary {
        background: #f3c969;
        color: #14120c;
        font-weight: 700;
      }
      :root[data-demo-theme="default"] button.primary {
        background: #7b5bf5;
        color: #ffffff;
      }
      button.primary:hover {
        filter: brightness(1.06);
      }
      .status-line {
        margin-top: 18px;
        padding-top: 14px;
        border-top: 1px solid rgba(255, 255, 255, 0.08);
        font-size: 12px;
        color: rgba(255, 255, 255, 0.56);
        font-variant-numeric: tabular-nums;
      }
    </style>
  </head>
  <body>
    <div class="main-nav-bars-container-demo">
      <div class="christmas-backdrop-demo" aria-hidden="true"></div>
      <header class="horizontal-nav-bar-demo" aria-label="Stremio Top Bar">
        <div class="top-brand-logo" title="Stremio">S</div>
        <div class="top-search-pill">
          <span>Search or paste link</span>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><path d="M21 21l-4.35-4.35"/></svg>
        </div>
        <div class="top-right-actions">
          <div class="top-avatar" title="Master Profile">M</div>
        </div>
      </header>
      <nav class="vertical-nav-bar-demo" aria-label="Stremio Navigation">
        <a class="nav-tab-button-demo selected-demo" href="#/" title="Board">
          <svg viewBox="0 0 24 24" fill="currentColor"><path d="M3 10.5L12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1v-9.5z"/></svg>
          <div class="nav-tab-label-demo">Board</div>
        </a>
        <a class="nav-tab-button-demo" href="#/discover" title="Discover">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="10"/><polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76"/></svg>
          <div class="nav-tab-label-demo">Discover</div>
        </a>
        <a class="nav-tab-button-demo" href="#/library" title="Library">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>
          <div class="nav-tab-label-demo">Library</div>
        </a>
        <a class="nav-tab-button-demo" href="#/calendar" title="Calendar">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>
          <div class="nav-tab-label-demo">Calendar</div>
        </a>
        <a class="nav-tab-button-demo" href="#/addons" title="Addons">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/></svg>
          <div class="nav-tab-label-demo">Addons</div>
        </a>
        <a class="nav-tab-button-demo" href="#/settings" title="Settings">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
          <div class="nav-tab-label-demo">Settings</div>
        </a>
      </nav>
      <main class="nav-content-container-demo stage">
        <div class="card">
          <h1>Stremio Enhanced — UI Preview</h1>
          <p>
            Simulates Stremio Web v5 with persistent top bar, rounded-hover left sidebar, and live transparent backdrop passthrough.
            Use the injected sidebar buttons (<strong>Offline</strong>, <strong>Party</strong>, <strong>Enhanced</strong>) or controls below.
          </p>

          <div class="section-label">Stremio Theme Sync</div>
          <div class="btn-row">
            <button type="button" class="primary" id="btn-toggle-theme">Theme: Default (Christmas)</button>
          </div>

          <div class="section-label">Route &amp; Overlay Scenarios</div>
          <div class="btn-row">
            <button type="button" id="btn-open-panel">Open Enhanced Settings</button>
            <button type="button" id="btn-scene-home">Home Route</button>
            <button type="button" id="btn-scene-detail">Detail (Stream Picker + More Like This)</button>
            <button type="button" id="btn-scene-intro">Player (Intro Skip Overlay)</button>
            <button type="button" id="btn-scene-outro">Player (Outro Skip + Next Episode)</button>
          </div>

          <div class="section-label">Overlay Triggers</div>
          <div class="btn-row">
            <button type="button" id="btn-watch-party">Toggle Watch Party Bar</button>
            <button type="button" id="btn-update-banner">Show Update Banner</button>
            <button type="button" id="btn-tap-sync">Trigger Tap-to-Sync (Shift+S)</button>
          </div>

          <div class="status-line" id="harness-status">Route: #/ · Idle</div>
        </div>
      </main>
    </div>

    <script>
      (function () {
        var settings = ${INITIAL_SETTINGS_JSON};
        var listeners = {
          extensions: new Set(),
          settings: new Set(),
          library: new Set(),
          update: new Set(),
          mpv: new Set(),
          nextEp: new Set(),
          party: new Set(),
          partyAction: new Set(),
          partyInvite: new Set(),
          downloads: new Set(),
          streams: new Set(),
        };

        function emit(key, val) {
          listeners[key].forEach(function (fn) {
            try { fn(val); } catch (e) { console.error(e); }
          });
        }
        function sub(key, fn) {
          listeners[key].add(fn);
          return function () { listeners[key].delete(fn); };
        }

        var mpvState = {
          active: false,
          playing: false,
          paused: true,
          buffering: false,
          currentTime: 0,
          duration: 1440,
          videoCodec: 'HEVC Main10',
          audioCodec: 'EAC3 5.1',
          hwdec: 'auto-safe',
          width: 3840,
          height: 2160,
          chapters: [
            { title: 'Opening Credits', time: 24 },
            { title: 'Act I', time: 108 },
            { title: 'End Credits', time: 1335 },
          ],
        };

        var library = {
          syncedAt: Date.now(),
          source: 'local-stremio',
          localStremioFound: true,
          hydratedFromLocal: true,
          user: { fullname: 'Desktop User', email: 'local@stremio' },
          watching: [
            {
              id: 'tt0903747',
              name: 'Breaking Bad',
              type: 'series',
              removed: false,
              temp: false,
              state: {
                timeOffsetMs: 420000,
                durationMs: 2880000,
                progressPercent: 42,
                videoId: 'tt0903747:1:2',
                season: 1,
                episode: 2,
                timesWatched: 1,
                flaggedWatched: false,
              },
              skipSegments: [
                { type: 'intro', startSec: 24, endSec: 108, source: 'introdb', confidence: 0.99 },
                { type: 'outro', startSec: 1335, endSec: 1435, source: 'introdb', confidence: 0.97 },
              ],
            },
          ],
          watchlist: [
            {
              id: 'tt1375666',
              name: 'Inception',
              type: 'movie',
              removed: false,
              temp: false,
              state: { timeOffsetMs: 0, durationMs: 8880000, progressPercent: 0, timesWatched: 0, flaggedWatched: false },
            },
          ],
          watched: [],
          addons: [
            { id: 'com.linvo.cinemeta', name: 'Cinemeta', version: '3.0.13', types: ['movie', 'series'] },
            { id: 'org.torrentio.addon', name: 'Torrentio RD', version: '0.0.14', types: ['movie', 'series'] },
          ],
          totalItems: 2,
        };

        var extensions = {
          pluginsDir: 'extensions/plugins',
          themesDir: 'extensions/themes',
          plugins: [
            {
              id: 'sample-logger.plugin.js',
              kind: 'plugin',
              name: 'Playback Segment Logger',
              description: 'Opt-in sample plugin listening to playback segment events.',
              version: '1.0.0',
              author: 'Stremio Enhanced',
              enabled: false,
              filePath: 'extensions/plugins/sample-logger.plugin.js',
              sizeBytes: 240,
            },
          ],
          themes: [
            {
              id: 'oled-dark.theme.css',
              kind: 'theme',
              name: 'OLED Pitch Black',
              description: 'Deepens Stremio backgrounds for OLED monitors.',
              version: '1.0.0',
              author: 'Stremio Enhanced',
              enabled: false,
              filePath: 'extensions/themes/oled-dark.theme.css',
              sizeBytes: 180,
            },
          ],
        };

        function makePosterDataUri(title, c1, c2, badge) {
          var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="480" viewBox="0 0 320 480">'
            + '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">'
            + '<stop offset="0%" stop-color="' + c1 + '"/><stop offset="100%" stop-color="' + c2 + '"/>'
            + '</linearGradient></defs>'
            + '<rect width="320" height="480" fill="url(#g)"/>'
            + '<circle cx="260" cy="95" r="110" fill="rgba(255,255,255,0.08)"/>'
            + '<circle cx="60" cy="390" r="130" fill="rgba(0,0,0,0.22)"/>'
            + '<text x="24" y="405" fill="rgba(255,255,255,0.92)" font-family="sans-serif" font-size="26" font-weight="800">' + title + '</text>'
            + '<text x="24" y="436" fill="rgba(255,255,255,0.65)" font-family="sans-serif" font-size="13" font-weight="600">' + badge + '</text>'
            + '</svg>';
          return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
        }

        var downloads = {
          directory: 'C:\\\\Users\\\\Viewer\\\\Downloads\\\\StremioEnhanced',
          items: [
            {
              id: 'dl-0',
              title: 'Stremio – Freedom to Stream',
              type: 'series',
              poster: makePosterDataUri('WITCH HAT', '#1c4d4a', '#0c2330', 'ANIME · 1080P'),
              sourceUrl: 'https://example.invalid/wha13.mkv',
              filePath: 'C:\\\\Users\\\\Viewer\\\\Downloads\\\\StremioEnhanced\\\\WitchHat.S01E13.mkv',
              fileName: '[Yameii] Witch Hat Atelier - S01E13 [English Dub 1080p].mkv',
              subtitlePaths: ['WitchHat.S01E13.eng.ass'],
              status: 'completed',
              bytesDownloaded: 1490000000,
              totalBytes: 1490000000,
              speedBytesPerSec: 0,
              createdAt: Date.now() - 1000000,
              completedAt: Date.now() - 900000,
            },
            {
              id: 'dl-1',
              title: 'Breaking Bad - S01E01 - Pilot',
              imdbId: 'tt0903747',
              type: 'series',
              season: 1,
              episode: 1,
              poster: makePosterDataUri('BREAKING BAD', '#234a2f', '#0f1b13', 'SERIES · 1080P'),
              sourceUrl: 'https://example.invalid/s01e01.mkv',
              filePath: 'C:\\\\Users\\\\Viewer\\\\Downloads\\\\StremioEnhanced\\\\S01E01.mkv',
              fileName: 'Breaking.Bad.S01E01.1080p.HEVC.mkv',
              subtitlePaths: ['S01E01.ara.ass', 'S01E01.eng.vtt'],
              status: 'completed',
              bytesDownloaded: 1810000000,
              totalBytes: 1810000000,
              speedBytesPerSec: 0,
              createdAt: Date.now() - 7200000,
              completedAt: Date.now() - 6000000,
            },
            {
              id: 'dl-2',
              title: "Breaking Bad - S01E02 - Cat's in the Bag...",
              imdbId: 'tt0903747',
              type: 'series',
              season: 1,
              episode: 2,
              poster: makePosterDataUri('BREAKING BAD', '#234a2f', '#0f1b13', 'SERIES · 1080P'),
              sourceUrl: 'https://example.invalid/s01e02.mkv',
              filePath: 'C:\\\\Users\\\\Viewer\\\\Downloads\\\\StremioEnhanced\\\\S01E02.mkv',
              fileName: 'Breaking.Bad.S01E02.1080p.HEVC.mkv',
              subtitlePaths: ['S01E02.ara.ass'],
              status: 'completed',
              bytesDownloaded: 1940000000,
              totalBytes: 1940000000,
              speedBytesPerSec: 0,
              createdAt: Date.now() - 3600000,
              completedAt: Date.now() - 3000000,
            },
            {
              id: 'dl-3',
              title: 'Dune: Part Two',
              imdbId: 'tt15239678',
              type: 'movie',
              poster: makePosterDataUri('DUNE: PART TWO', '#b45309', '#2b1307', '4K HDR · HEVC'),
              sourceUrl: 'https://example.invalid/dune2.mkv',
              filePath: 'C:\\\\Users\\\\Viewer\\\\Downloads\\\\StremioEnhanced\\\\Dune2.mkv',
              fileName: 'Dune.Part.Two.2024.2160p.HEVC.mkv',
              subtitlePaths: ['Dune2.eng.vtt'],
              status: 'completed',
              bytesDownloaded: 5420000000,
              totalBytes: 5420000000,
              speedBytesPerSec: 0,
              createdAt: Date.now() - 1800000,
              completedAt: Date.now() - 1200000,
            },
            {
              id: 'dl-4',
              title: 'Severance - S02E01',
              imdbId: 'tt11280740',
              type: 'series',
              season: 2,
              episode: 1,
              sourceUrl: 'https://example.invalid/sev.mkv',
              filePath: 'C:\\\\Users\\\\Viewer\\\\Downloads\\\\StremioEnhanced\\\\Severance.S02E01.mkv',
              fileName: 'Severance.S02E01.1080p.mkv',
              subtitlePaths: [],
              status: 'downloading',
              bytesDownloaded: 640000000,
              totalBytes: 1520000000,
              speedBytesPerSec: 18500000,
              etaSeconds: 48,
              createdAt: Date.now() - 60000,
            },
          ],
        };

        var watchParty = {
          status: 'idle',
          isHost: false,
          hostOnlyControl: true,
          clientId: 'preview-host',
          nickname: 'Viewer',
          members: [],
          remotePlayback: null,
          chat: [],
        };

        var updateStatus = {
          phase: 'up-to-date',
          currentVersion: ${JSON.stringify(PKG_VERSION)},
          checkedAt: Date.now(),
        };

        var nextEpisodeState = {
          status: 'ready',
          forVideoId: 'tt0903747:1:2',
          nextEpisode: {
            imdbId: 'tt0903747',
            seriesTitle: 'Breaking Bad',
            season: 1,
            episode: 3,
            videoId: 'tt0903747:1:3',
            episodeTitle: "...And the Bag's in the River",
          },
          bytesPreloaded: 12582912,
          playerHashUrl: '#/player/demo/meta/addon/series/tt0903747/tt0903747%3A1%3A3',
        };

        var sampleStreams = {
          videoId: 'tt0903747:1:2',
          preferredSubLang: 'ara',
          probedCount: 2,
          queriedAddons: 2,
          fetchedAt: Date.now(),
          streams: [
            {
              id: 's1',
              stream: { name: '[RD+] Torrentio 4K', url: 'https://example.invalid/4k.mkv' },
              score: 1850,
              displayName: '[RD+] Torrentio 4K',
              displayTitle: 'Breaking.Bad.S01E02.2160p.HEVC.HDR.Multi-Sub.mkv',
              addonName: 'Torrentio RD',
              resolution: '4K',
              resolutionPx: 2160,
              isCachedDebrid: true,
              debridProvider: 'RD+',
              seeders: null,
              sizeBytes: 4820000000,
              sizeLabel: '4.49 GB',
              codec: 'HEVC',
              isHdr: true,
              hasPreferredSubHint: true,
              hasMultiSubHint: true,
              hasVerifiedPreferredSub: true,
              hasVerifiedPreferredAss: true,
              reasons: ['Embedded Arabic (ASS)', 'Cached RD+', '4K'],
              playerHashUrl: '#/player/demo/meta/addon/series/tt0903747/tt0903747%3A1%3A2',
            },
            {
              id: 's2',
              stream: { name: '[RD+] Torrentio 1080p', url: 'https://example.invalid/1080p.mkv' },
              score: 1520,
              displayName: '[RD+] Torrentio 1080p',
              displayTitle: 'Breaking.Bad.S01E02.1080p.HEVC.Multi-Sub.mkv',
              addonName: 'Torrentio RD',
              resolution: '1080p',
              resolutionPx: 1080,
              isCachedDebrid: true,
              debridProvider: 'RD+',
              seeders: null,
              sizeBytes: 1940000000,
              sizeLabel: '1.81 GB',
              codec: 'HEVC',
              isHdr: false,
              hasPreferredSubHint: true,
              hasMultiSubHint: true,
              hasVerifiedPreferredSub: true,
              hasVerifiedPreferredAss: false,
              reasons: ['Embedded Arabic', 'Cached RD+', '1080p'],
              playerHashUrl: '#/player/demo/meta/addon/series/tt0903747/tt0903747%3A1%3A2',
            },
          ],
          recommended: null,
        };
        sampleStreams.recommended = sampleStreams.streams[0];

        window.__stremioEnhancedIPC = {
          getSettings: async () => settings,
          updateSettings: async (patch) => {
            settings = Object.assign({}, settings, patch);
            emit('settings', settings);
            return settings;
          },
          getSkipSegments: async () => ({
            segments: [
              { type: 'intro', startSec: 24, endSec: 108, source: 'introdb', confidence: 0.99 },
              { type: 'outro', startSec: 1335, endSec: 1435, source: 'introdb', confidence: 0.97 },
            ],
            cached: true,
            sourcesQueried: ['introdb'],
          }),
          getAssFallbackFont: async () => null,
          listExtensions: async () => extensions,
          readExtensionSource: async (_kind, id) => '// Source preview for ' + id + '\\n',
          getEnabledPluginScripts: async () => [],
          toggleExtension: async (kind, id, enabled) => {
            var arr = kind === 'plugin' ? extensions.plugins : extensions.themes;
            arr.forEach(function (x) { if (x.id === id) x.enabled = enabled; });
            emit('extensions', extensions);
            return extensions;
          },
          openExtensionsFolder: async () => {},
          probeStreamingServer: async () => ({ online: true, url: 'http://127.0.0.1:11470', checkedAt: Date.now(), keyframeSeekFixActive: true }),
          pluginStorageGet: async () => null,
          pluginStorageSet: async () => {},
          notifyRuntimeReady: async () => {},
          getLibrarySnapshot: async () => library,
          syncLibrary: async () => { library.syncedAt = Date.now(); emit('library', library); return library; },
          reimportLocalStremio: async () => ({ imported: true, keysImported: 2, message: 'Synced preview library.' }),
          getUpdateStatus: async () => updateStatus,
          checkForUpdates: async () => updateStatus,
          downloadAndInstallUpdate: async () => updateStatus,
          quitAndInstallUpdate: async () => {},
          getMpvStatus: async () => ({ available: true, enabled: true, initialized: true, mpvVersion: 'libmpv 0.39 (Preview)', hwdec: 'auto-safe', streamMode: 'direct-proxy', lastLoadMs: 280 }),
          mpvSeek: async (sec) => { mpvState.currentTime = sec; emit('mpv', Object.assign({}, mpvState)); updateStatusText(); },
          mpvSetPaused: async (paused) => { mpvState.paused = paused; mpvState.playing = mpvState.active && !paused; emit('mpv', Object.assign({}, mpvState)); },
          mpvSetSubDelay: async () => {},
          mpvSetAnimeUpscale: async (preset) => ({ ok: true, preset }),
          mpvSetSubtitleStylePreset: async () => {},
          mpvPlayLocalFile: async () => ({ ok: true }),
          mpvStopLocalFile: async () => {},
          getBundledFonts: async () => [],
          relaunchApp: async () => {},
          getDownloads: async () => downloads,
          startDownload: async (req) => {
            var item = { id: 'dl-' + Date.now(), title: req.title || 'Media', sourceUrl: '', filePath: '', fileName: req.filenameHint || 'video.mkv', subtitlePaths: [], status: 'completed', bytesDownloaded: 1024, totalBytes: 1024, speedBytesPerSec: 0, createdAt: Date.now() };
            downloads.items.unshift(item);
            emit('downloads', downloads);
            return item;
          },
          pauseDownload: async () => null,
          resumeDownload: async () => null,
          cancelDownload: async () => true,
          removeDownload: async (id) => { downloads.items = downloads.items.filter(function (i) { return i.id !== id; }); emit('downloads', downloads); return true; },
          openDownloadsFolder: async () => {},
          chooseDownloadDirectory: async () => downloads.directory,
          getRecommendedStreams: async () => sampleStreams,
          prewarmStream: async () => ({ ok: true }),
          preloadNextEpisode: async () => { emit('nextEp', nextEpisodeState); return nextEpisodeState; },
          getNextEpisodeState: async () => nextEpisodeState,
          cancelNextEpisodePreload: async () => {},
          getMoreLikeThis: async () => ({
            items: [
              { id: 'tt3032476', type: 'series', name: 'Better Call Saul', year: '2015', imdbRating: '9.0', genres: ['Crime', 'Drama'], reason: 'Same universe', score: 98, source: 'cinemeta' },
              { id: 'tt5071412', type: 'series', name: 'Ozark', year: '2017', imdbRating: '8.5', genres: ['Crime', 'Thriller'], reason: 'Similar tension', score: 91, source: 'cinemeta' },
              { id: 'tt0944947', type: 'series', name: 'Narcos', year: '2015', imdbRating: '8.8', genres: ['Crime', 'Drama'], reason: 'High-stakes drama', score: 89, source: 'cinemeta' },
            ],
            sourceLabel: 'Cinemeta',
            cached: true,
            fetchedAt: Date.now(),
          }),
          getPersonalizedRecommendations: async () => ({ items: [], sourceLabel: 'Cinemeta', cached: true, fetchedAt: Date.now() }),
          autoSyncSubtitles: async () => ({ ok: true, offsetSec: -0.35, confidence: 0.94, method: 'embedded-reference', matchedCues: 42, message: 'Synced -0.35s' }),
          verifySubtitlesBatch: async () => ({ ok: true, method: 'embedded-reference', verified: [], duplicatesCollapsed: 0, filteredOut: 0, totalChecked: 0 }),
          getSubtitleCueList: async () => [
            { startSec: 28, endSec: 34, text: 'Sample subtitle cue for Tap-to-Sync' },
            { startSec: 1340, endSec: 1348, text: 'Outro subtitle cue' },
          ],
          mpvLoadRetimedSub: async () => ({ ok: true }),
          mpvClearRetimedSub: async () => {},
          getWatchPartyState: async () => watchParty,
          createWatchParty: async (opts) => {
            watchParty = {
              status: 'connected',
              roomCode: 'SE7K9P.A8F2E4C1B9D0374A',
              inviteLink: 'stremio-enhanced://party/SE7K9P.A8F2E4C1B9D0374A',
              isHost: true,
              hostOnlyControl: opts && opts.hostOnlyControl !== undefined ? opts.hostOnlyControl : true,
              clientId: 'preview-host',
              nickname: (opts && opts.nickname) || 'Viewer',
              members: [{ clientId: 'preview-host', nickname: (opts && opts.nickname) || 'Viewer', isHost: true, lastSeenAt: Date.now() }],
              remotePlayback: null,
              chat: [{ id: 'c1', clientId: 'system', nickname: 'System', text: 'Encrypted Watch Party active.', sentAt: Date.now(), system: true }],
              latencyMs: 16,
            };
            emit('party', watchParty);
            return watchParty;
          },
          joinWatchParty: async (req) => window.__stremioEnhancedIPC.createWatchParty({ nickname: req.nickname }),
          leaveWatchParty: async () => {
            watchParty = { status: 'idle', isHost: false, hostOnlyControl: true, clientId: 'preview-host', nickname: 'Viewer', members: [], remotePlayback: null, chat: [] };
            emit('party', watchParty);
            return watchParty;
          },
          setWatchPartyHostOnly: async (v) => { watchParty.hostOnlyControl = v; emit('party', watchParty); return watchParty; },
          sendWatchPartyChat: async (text) => {
            watchParty.chat.push({ id: 'm-' + Date.now(), clientId: 'preview-host', nickname: watchParty.nickname, text, sentAt: Date.now() });
            emit('party', Object.assign({}, watchParty));
          },
          publishWatchPartyPlayback: async () => {},
          onExtensionsChanged: (fn) => sub('extensions', fn),
          onSettingsChanged: (fn) => sub('settings', fn),
          onLibraryChanged: (fn) => sub('library', fn),
          onUpdateStatusChanged: (fn) => sub('update', fn),
          onMpvPlaybackChanged: (fn) => sub('mpv', fn),
          onNextEpisodeChanged: (fn) => sub('nextEp', fn),
          onWatchPartyChanged: (fn) => sub('party', fn),
          onWatchPartyAction: (fn) => sub('partyAction', fn),
          onWatchPartyInvite: (fn) => sub('partyInvite', fn),
          onDownloadsChanged: (fn) => sub('downloads', fn),
          onStreamsUpdated: (fn) => sub('streams', fn),
          getDebugSnapshot: async () => ({
            generatedAt: Date.now(),
            appVersion: ${JSON.stringify(PKG_VERSION)},
            platform: 'win32',
            arch: 'x64',
            electronVersion: '36.9.5',
            mpvStatus: { available: true, enabled: true, initialized: true, mpvVersion: '0.39.0', hwdec: 'd3d11va', streamMode: 'direct-proxy', lastLoadMs: 280 },
            serverStatus: { online: true, url: 'http://127.0.0.1:11470', checkedAt: Date.now(), managedByApp: true, transcodeProfile: 'nvenc' },
            proxyPort: 11479,
            bypassLocalProxy: false,
            verboseMpvLogs: false,
            mpvProps: { 'hwdec-current': 'd3d11va', 'vo-configured': 'gpu-next' },
            logFilePath: 'C:\\\\Users\\\\Viewer\\\\AppData\\\\Roaming\\\\stremio-enhanced\\\\debug.log',
            entries: [
              { id: 1, ts: Date.now() - 4000, level: 'info', source: 'mpv', message: 'libmpv initialized with d3d11va hardware decoding' },
              { id: 2, ts: Date.now() - 1200, level: 'info', source: 'proxy', message: 'Local stream proxy listening on 127.0.0.1:11479' },
            ],
          }),
          clearDebugLogs: async () => {},
          runDebugHealthCheck: async () => window.__stremioEnhancedIPC.getDebugSnapshot(),
          setDebugOptions: async () => window.__stremioEnhancedIPC.getDebugSnapshot(),
          openDebugLogFile: async () => {},
          reportDebugLog: async () => {},
        };

        function updateStatusText() {
          var el = document.getElementById('harness-status');
          if (!el) return;
          el.textContent = 'Route: ' + (window.location.hash || '#/') + (mpvState.active ? ' · Playback ' + Math.round(mpvState.currentTime) + 's / ' + mpvState.duration + 's' : ' · Idle');
        }

        function setPlayerTime(sec) {
          window.location.hash = '#/player/demo/meta/addon/series/tt0903747/tt0903747%3A1%3A2';
          setTimeout(function () {
            mpvState.active = true;
            mpvState.paused = false;
            mpvState.playing = true;
            mpvState.currentTime = sec;
            emit('mpv', Object.assign({}, mpvState));
            if (sec >= 1335) emit('nextEp', nextEpisodeState);
            updateStatusText();
          }, 120);
        }

        document.getElementById('btn-toggle-theme').addEventListener('click', function () {
          var isDefault = document.documentElement.getAttribute('data-demo-theme') === 'default';
          if (isDefault) {
            document.documentElement.removeAttribute('data-demo-theme');
            this.textContent = 'Theme: Default (Christmas)';
          } else {
            document.documentElement.setAttribute('data-demo-theme', 'default');
            this.textContent = 'Theme: Default (Dark Purple)';
          }
        });
        document.getElementById('btn-open-panel').addEventListener('click', function () {
          window.dispatchEvent(new CustomEvent('se:toggle-panel'));
        });
        document.getElementById('btn-scene-home').addEventListener('click', function () {
          mpvState.active = false;
          emit('mpv', Object.assign({}, mpvState));
          window.location.hash = '#/';
          updateStatusText();
        });
        document.getElementById('btn-scene-detail').addEventListener('click', function () {
          mpvState.active = false;
          emit('mpv', Object.assign({}, mpvState));
          window.location.hash = '#/detail/series/tt0903747/tt0903747%3A1%3A2';
          updateStatusText();
        });
        document.getElementById('btn-scene-intro').addEventListener('click', function () {
          setPlayerTime(30);
        });
        document.getElementById('btn-scene-outro').addEventListener('click', function () {
          setPlayerTime(1345);
        });
        document.getElementById('btn-watch-party').addEventListener('click', function () {
          if (watchParty.status === 'connected') {
            window.__stremioEnhancedIPC.leaveWatchParty();
          } else {
            window.__stremioEnhancedIPC.createWatchParty({ nickname: 'Viewer' });
          }
        });
        document.getElementById('btn-update-banner').addEventListener('click', function () {
          updateStatus = { phase: 'available', currentVersion: ${JSON.stringify(PKG_VERSION)}, availableVersion: '1.6.0', checkedAt: Date.now() };
          emit('update', updateStatus);
        });
        document.getElementById('btn-tap-sync').addEventListener('click', function () {
          if (!mpvState.active) setPlayerTime(30);
          setTimeout(function () {
            window.dispatchEvent(new KeyboardEvent('keydown', { key: 'S', code: 'KeyS', shiftKey: true, bubbles: true }));
          }, 180);
        });
      })();
    </script>
    <script src="/dist/renderer.iife.js"></script>
  </body>
</html>`;
}

function serveSafe(res: import('node:http').ServerResponse, base: string, rel: string): boolean {
  const full = resolve(base, decodeURIComponent(rel).replace(/^\/+/, ''));
  if (full !== base && !full.startsWith(base + sep)) {
    res.writeHead(403);
    res.end('Forbidden');
    return true;
  }
  if (!existsSync(full)) return false;
  res.writeHead(200, { 'Content-Type': MIME[extname(full).toLowerCase()] ?? 'application/octet-stream' });
  res.end(readFileSync(full));
  return true;
}

const server = createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(renderPreviewHtml());
    return;
  }
  if (url.pathname.startsWith('/dist/') && serveSafe(res, DIST_DIR, url.pathname.slice(6))) return;
  if ((url.pathname === '/icon.png' || url.pathname === '/favicon.ico') && serveSafe(res, ASSETS_DIR, url.pathname.slice(1))) return;
  res.writeHead(404);
  res.end('Not found');
});

server.listen(PORT, HOST, () => {
  console.log(`Stremio Enhanced preview harness running on http://${HOST}:${PORT}`);
});
