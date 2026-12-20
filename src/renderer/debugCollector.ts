import type { DebugLogLevel, EnhancedBridgeAPI } from '../shared/types';

const VIDEO_ERROR_NAMES: Record<number, string> = {
  1: 'MEDIA_ERR_ABORTED',
  2: 'MEDIA_ERR_NETWORK',
  3: 'MEDIA_ERR_DECODE',
  4: 'MEDIA_ERR_SRC_NOT_SUPPORTED',
};

const RELEVANT_CONSOLE_RE =
  /player|video|mpv|hls|stream|media|error|shell|transport|11470|codec|demux|cors|network|failed|abort|undefined/i;

function sanitizeHashRoute(hash: string): string {
  if (!hash) return '#/';
  if (hash.startsWith('#/player/')) {
    return `#/player/<encoded:${hash.length}>`;
  }
  return hash.length > 96 ? `${hash.slice(0, 96)}...` : hash;
}

function serializeConsoleArg(arg: unknown): string {
  if (arg instanceof Error) {
    return `${arg.name}: ${arg.message}`;
  }
  if (typeof arg === 'string') return arg;
  if (typeof arg === 'number' || typeof arg === 'boolean' || arg === null || arg === undefined) {
    return String(arg);
  }
  try {
    const json = JSON.stringify(arg);
    return json.length > 400 ? `${json.slice(0, 397)}...` : json;
  } catch {
    return String(arg);
  }
}

function describeShellEnv(): string {
  const w = window as unknown as {
    chrome?: { webview?: unknown };
    qt?: { webChannelTransport?: unknown };
    __stremioShellTransport?: unknown;
  };
  const hasChromeWebview = Boolean(w.chrome && typeof w.chrome === 'object' && w.chrome.webview);
  const hasQt = Boolean(w.qt && typeof w.qt === 'object' && w.qt.webChannelTransport);
  const hasBridgeTransport = Boolean(w.__stremioShellTransport);
  const videoCount = document.querySelectorAll('video').length;
  return `chrome.webview=${hasChromeWebview} qt.transport=${hasQt} shellTransport=${hasBridgeTransport} videos=${videoCount} route=${sanitizeHashRoute(window.location.hash)}`;
}

/**
 * Lightweight renderer-side diagnostic collector that captures Stremio Web playback errors
 * (`PLAYER_VIDEO_ERROR_*`), HTML5 `<video>` error codes, failed local streaming server requests,
 * console errors, and ShellTransport environment state so root causes can be diagnosed in 1 run.
 */
export class DebugCollector {
  private installed = false;
  private lastErrorToast = '';
  private lastErrorToastAt = 0;
  private observer: MutationObserver | null = null;
  private observerActive = false;
  private lastObservedHash = '';

  constructor(private readonly bridge: EnhancedBridgeAPI) {}

  install(): void {
    if (this.installed) return;
    this.installed = true;
    this.lastObservedHash = window.location.hash || '#/';

    this.send('info', 'Renderer debug collector active', describeShellEnv());

    // 1. Track route transitions (especially entering #/detail/... and #/player/...)
    const onRouteChange = () => {
      const rawHash = window.location.hash || '#/';
      if (rawHash === this.lastObservedHash) return;
      this.lastObservedHash = rawHash;
      const route = sanitizeHashRoute(rawHash);
      const onPlayer = route.startsWith('#/player/');
      this.setErrorObserverActive(onPlayer);
      if (onPlayer) {
        this.send('info', 'Navigated to player route', describeShellEnv());
      } else if (route.startsWith('#/detail/')) {
        this.send('info', `[PERF] Navigated to detail route (${route})`);
      }
    };
    window.addEventListener('hashchange', onRouteChange);
    window.addEventListener('popstate', onRouteChange);
    window.addEventListener('se:routechange', onRouteChange);

    // 2. Capture global uncaught errors & unhandled promise rejections
    window.addEventListener('error', (event) => {
      if (event.target instanceof HTMLVideoElement || event.target instanceof HTMLAudioElement) {
        this.reportMediaElementError(event.target);
        return;
      }
      if (event instanceof ErrorEvent && event.message) {
        this.send(
          'error',
          `Window error: ${event.message}`,
          `${event.filename ? `${event.filename}:${event.lineno}` : ''} ${describeShellEnv()}`,
        );
      }
    }, true);

    window.addEventListener('unhandledrejection', (event) => {
      const reason = serializeConsoleArg(event.reason);
      if (RELEVANT_CONSOLE_RE.test(reason)) {
        this.send('error', `Unhandled rejection: ${reason}`, describeShellEnv());
      }
    });

    // 3. Detect if Stremio Web starts loading an HTML5 <video> element directly
    document.addEventListener(
      'loadstart',
      (event) => {
        if (event.target instanceof HTMLVideoElement) {
          const v = event.target;
          this.send(
            'warn',
            'HTML5 <video> loadstart detected (web player active)',
            `src=${v.currentSrc || v.src || 'empty'} ${describeShellEnv()}`,
          );
        }
      },
      true,
    );

    // 4. Non-invasively hook console.error & console.warn for playback/player diagnostics
    const origError = console.error.bind(console);
    console.error = (...args: unknown[]) => {
      try {
        const joined = args.map(serializeConsoleArg).join(' ');
        if (joined && RELEVANT_CONSOLE_RE.test(joined)) {
          this.send('error', `console.error: ${joined}`);
        }
      } catch {
        // Never break console
      }
      origError(...args);
    };

    const origWarn = console.warn.bind(console);
    console.warn = (...args: unknown[]) => {
      try {
        const joined = args.map(serializeConsoleArg).join(' ');
        if (joined && /player|video|mpv|hls|11470|shell|transport|stream/i.test(joined)) {
          this.send('warn', `console.warn: ${joined}`);
        }
      } catch {
        // Never break console
      }
      origWarn(...args);
    };

    // 5. Observe local server, addon, and slow network fetches with millisecond timing
    if (typeof window.fetch === 'function') {
      const origFetch = window.fetch.bind(window);
      window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const isLocalServer = /^https?:\/\/(?:127\.0\.0\.1|localhost):11470\//i.test(url);
        const isAddonOrMeta = /\/(stream|subtitles|meta|catalog)\//i.test(url);
        const method = init?.method ?? 'GET';
        const t0 = performance.now();
        try {
          const res = await origFetch(input, init);
          const ms = Math.round(performance.now() - t0);
          if (isLocalServer && (!res.ok || /\/hlsv2\//i.test(url) || ms >= 300)) {
            this.send(
              res.ok ? 'info' : 'error',
              `${res.ok ? '[PERF] ' : ''}fetch ${method} HTTP ${res.status} in ${ms}ms`,
              url,
            );
          } else if (isAddonOrMeta && (!res.ok || ms >= 400)) {
            this.send(
              res.ok ? 'info' : 'warn',
              `[PERF] addon fetch ${method} HTTP ${res.status} in ${ms}ms`,
              url,
            );
          }
          return res;
        } catch (err) {
          const ms = Math.round(performance.now() - t0);
          if (isLocalServer || isAddonOrMeta) {
            this.send(
              'error',
              `fetch failed after ${ms}ms: ${err instanceof Error ? err.message : String(err)}`,
              url,
            );
          }
          throw err;
        }
      };
    }

    // 6. Watch DOM for Stremio Web's PLAYER_VIDEO_ERROR_* toast messages (only on player route,
    //    inspecting added/mutated nodes directly without forcing full-page innerText reflows)
    const startObserver = () => {
      if (!document.body || this.observer) return;
      this.observer = new MutationObserver((mutations) => {
        if (!window.location.hash.startsWith('#/player/')) {
          this.setErrorObserverActive(false);
          return;
        }
        for (const m of mutations) {
          if (m.type === 'characterData') {
            const txt = m.target.textContent;
            if (txt && this.checkTextForPlayerErrorToast(txt)) return;
          } else if (m.type === 'childList') {
            for (const node of Array.from(m.addedNodes)) {
              const txt = node.textContent;
              if (txt && this.checkTextForPlayerErrorToast(txt)) return;
            }
          }
        }
      });
      this.setErrorObserverActive(window.location.hash.startsWith('#/player/'));
    };

    if (document.body) {
      startObserver();
    } else {
      document.addEventListener('DOMContentLoaded', startObserver, { once: true });
    }
  }

  private setErrorObserverActive(active: boolean): void {
    if (!this.observer) return;
    if (active && !this.observerActive && document.body) {
      this.observer.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
      });
      this.observerActive = true;
    } else if (!active && this.observerActive) {
      this.observer.disconnect();
      this.observerActive = false;
    }
  }

  private reportMediaElementError(media: HTMLMediaElement): void {
    const err = media.error;
    const code = err?.code ?? 0;
    const codeName = VIDEO_ERROR_NAMES[code] ?? `UNKNOWN(${code})`;
    this.send(
      'error',
      `HTML5 <${media.tagName.toLowerCase()}> error: ${codeName}`,
      `msg=${err?.message || 'none'} netState=${media.networkState} readyState=${media.readyState} src=${media.currentSrc || media.src || 'empty'} ${describeShellEnv()}`,
    );
  }

  private checkTextForPlayerErrorToast(text: string): boolean {
    try {
      const match = /PLAYER_VIDEO_ERROR_[A-Za-z0-9_]+|MEDIA_ERR_[A-Z_]+/.exec(text);
      if (!match) return false;
      const token = match[0];
      const now = Date.now();
      if (token === this.lastErrorToast && now - this.lastErrorToastAt < 4000) {
        return true;
      }
      this.lastErrorToast = token;
      this.lastErrorToastAt = now;
      const videos = Array.from(document.querySelectorAll('video'));
      const videoInfo = videos
        .map(
          (v, idx) =>
            `v${idx}[err=${v.error?.code ?? 'none'},net=${v.networkState},ready=${v.readyState},src=${v.currentSrc ? v.currentSrc.slice(0, 80) : 'empty'}]`,
        )
        .join(' ');
      this.send(
        'error',
        `Stremio Web toast detected: ${token}`,
        `${describeShellEnv()}${videoInfo ? ` ${videoInfo}` : ''}`,
      );
      return true;
    } catch {
      return false;
    }
  }

  private send(level: DebugLogLevel, message: string, details?: string): void {
    try {
      this.bridge.logRendererDiagnostic(level, message, details);
    } catch {
      // Ignore IPC send failures
    }
  }
}
