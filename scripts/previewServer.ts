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
        background: #0b0d12;
        color: #f4f6fa;
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
        -webkit-font-smoothing: antialiased;
      }
      .preview-shell {
        display: flex;
        min-height: 100vh;
      }
      .vertical-nav-bar-demo {
        position: fixed;
        top: 0;
        left: 0;
        bottom: 0;
        width: 82px;
        background: #0e1017;
        border-right: 1px solid rgba(255, 255, 255, 0.08);
        display: flex;
        flex-direction: column;
        align-items: center;
        padding: 16px 0;
        gap: 2px;
        z-index: 10;
      }
      .nav-tab-button-demo {
        width: 100%;
        min-height: 62px;
        padding: 10px 6px;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 5px;
        color: rgba(255, 255, 255, 0.68);
        text-decoration: none;
        font-size: 11px;
        font-weight: 600;
        transition: background 140ms ease, color 140ms ease;
      }
      .nav-tab-button-demo:hover,
      .nav-tab-button-demo.selected-demo {
        color: #ffffff;
        background: rgba(255, 255, 255, 0.06);
      }
      .nav-tab-button-demo svg {
        width: 22px;
        height: 22px;
      }
      .nav-tab-label-demo {
        font-size: 11px;
        line-height: 1.2;
      }
      .stage {
        flex: 1;
        min-height: 100vh;
        margin-left: 82px;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        padding: 72px 24px 160px;
        background:
          radial-gradient(ellipse 70% 50% at 50% 0%, rgba(245, 158, 11, 0.06), transparent 65%),
          #0b0d12;
      }
      .card {
        width: 100%;
        max-width: 680px;
        background: #12161f;
        border: 1px solid rgba(255, 255, 255, 0.09);
        border-radius: 14px;
        padding: 24px 26px;
        box-shadow: 0 18px 48px rgba(0, 0, 0, 0.45);
      }
      h1 {
        margin: 0 0 6px;
        font-size: 20px;
        font-weight: 700;
        letter-spacing: -0.02em;
      }
      p {
        margin: 0 0 18px;
        font-size: 13.5px;
        line-height: 1.55;
        color: #9aa4b6;
      }
      .section-label {
        font-size: 11px;
        font-weight: 700;
        letter-spacing: 0.06em;
        text-transform: uppercase;
        color: #687387;
        margin: 18px 0 10px;
      }
      .btn-row {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
      }
      button {
        height: 34px;
        padding: 0 13px;
        border-radius: 8px;
        border: 1px solid rgba(255, 255, 255, 0.14);
        background: #181d29;
        color: #f4f6fa;
        font-size: 12.5px;
        font-weight: 600;
        cursor: pointer;
        transition: background 140ms ease, border-color 140ms ease;
      }
      button:hover {
        background: #202737;
        border-color: rgba(255, 255, 255, 0.24);
      }
      button.primary {
        background: #f59e0b;
        border-color: #f59e0b;
        color: #110c02;
        font-weight: 700;
      }
      button.primary:hover {
        background: #fbbf24;
        border-color: #fbbf24;
      }
      .status-line {
        margin-top: 18px;
        padding-top: 14px;
        border-top: 1px solid rgba(255, 255, 255, 0.08);
        font-size: 12px;
        color: #9aa4b6;
        font-variant-numeric: tabular-nums;
      }
    </style>
  </head>
  <body>
    <div class="preview-shell">
      <nav class="vertical-nav-bar-demo" aria-label="Stremio Navigation">
        <a class="nav-tab-button-demo selected-demo" href="#/" title="Board">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>
          <div class="nav-tab-label-demo">Board</div>
        </a>
        <a class="nav-tab-button-demo" href="#/discover" title="Discover">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><circle cx="12" cy="12" r="10"/><polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76"/></svg>
          <div class="nav-tab-label-demo">Discover</div>
        </a>
        <a class="nav-tab-button-demo" href="#/library" title="Library">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>
          <div class="nav-tab-label-demo">Library</div>
        </a>
        <a class="nav-tab-button-demo" href="#/addons" title="Addons">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/></svg>
          <div class="nav-tab-label-demo">Addons</div>
        </a>
        <a class="nav-tab-button-demo" href="#/settings" title="Settings">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
          <div class="nav-tab-label-demo">Settings</div>
        </a>
      </nav>
      <main class="stage">
        <div class="card">
          <h1>Stremio Enhanced — Electron Overlay Preview</h1>
          <p>
            Live preview harness mounting your compiled Electron renderer bundle
            (<code>dist/renderer.iife.js</code>). Use the injected left sidebar buttons
            (<strong>Offline</strong>, <strong>Party</strong>, <strong>Enhanced</strong>) or the controls below.
          </p>

          <div class="section-label">Route &amp; Overlay Scenarios</div>
          <div class="btn-row">
            <button type="button" class="primary" id="btn-open-panel">Open Enhanced Settings</button>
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

        var downloads = {
          directory: 'C:\\\\Users\\\\Viewer\\\\Downloads\\\\StremioEnhanced',
          items: [
            {
              id: 'dl-1',
              title: 'Breaking Bad - S01E01 - Pilot',
              imdbId: 'tt0903747',
              type: 'series',
              season: 1,
              episode: 1,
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
