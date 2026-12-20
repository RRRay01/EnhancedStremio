import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { formatDiagnosticReport, redactUrlForLogs } from '../shared/debugFormat';
import type {
  DebugLogEntry,
  DebugLogLevel,
  DebugLogSource,
  LoadTimingPhase,
  LoadTimingTrace,
} from '../shared/types';

export { formatDiagnosticReport, redactUrlForLogs };

const MAX_IN_MEMORY_ENTRIES = 1000;
const MAX_LOAD_TRACES = 12;
const MAX_MESSAGE_LEN = 600;
const MAX_DETAILS_LEN = 1200;
const FLUSH_INTERVAL_MS = 250;
const FLUSH_BATCH_THRESHOLD = 32;

function truncateText(text: string, maxLen: number): string {
  const clean = text.replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 3)}...`;
}

export class PlaybackDiagnostics {
  private readonly logFilePath: string | null;
  private readonly entries: DebugLogEntry[] = [];
  private readonly loadTraces: LoadTimingTrace[] = [];
  private activeLoadId: number | null = null;
  private lastPlayerRouteAt = 0;
  private readonly pendingLines: string[] = [];
  private flushTimer: NodeJS.Timeout | null = null;
  private flushInFlight = false;
  private readonly startedAt = Date.now();
  private nextId = 1;
  private bypassLocalProxy = false;
  private verboseMpvLogs = false;

  constructor(userDataDir?: string) {
    if (userDataDir) {
      this.logFilePath = join(userDataDir, 'playback-debug.log');
      try {
        mkdirSync(dirname(this.logFilePath), { recursive: true });
        writeFileSync(
          this.logFilePath,
          `=== Stremio Enhanced Playback Debug Log (${new Date().toISOString()}) ===\n`,
          'utf8',
        );
      } catch {
        // Non-fatal if log file cannot be written
      }
    } else {
      this.logFilePath = null;
    }
  }

  getLogFilePath(): string | null {
    return this.logFilePath;
  }

  isBypassLocalProxy(): boolean {
    return this.bypassLocalProxy;
  }

  setBypassLocalProxy(enabled: boolean): void {
    this.bypassLocalProxy = Boolean(enabled);
    this.log(
      'system',
      'info',
      `Local Stream Proxy bypass ${this.bypassLocalProxy ? 'ENABLED (Direct Mode)' : 'DISABLED (Proxy Active)'}`,
    );
  }

  isVerboseMpvLogs(): boolean {
    return this.verboseMpvLogs;
  }

  setVerboseMpvLogs(enabled: boolean): void {
    this.verboseMpvLogs = Boolean(enabled);
    this.log(
      'system',
      'info',
      `Verbose libmpv logs ${this.verboseMpvLogs ? 'ENABLED (level=v)' : 'DISABLED (level=info)'}`,
    );
  }

  private scheduleFlush(): void {
    if (!this.logFilePath || this.pendingLines.length === 0) return;
    if (this.pendingLines.length >= FLUSH_BATCH_THRESHOLD) {
      if (this.flushTimer) {
        clearTimeout(this.flushTimer);
        this.flushTimer = null;
      }
      void this.flushAsync();
      return;
    }
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        void this.flushAsync();
      }, FLUSH_INTERVAL_MS);
      this.flushTimer.unref?.();
    }
  }

  private async flushAsync(): Promise<void> {
    if (!this.logFilePath || this.flushInFlight || this.pendingLines.length === 0) return;
    this.flushInFlight = true;
    try {
      while (this.pendingLines.length > 0) {
        const chunk = this.pendingLines.splice(0).join('');
        await appendFile(this.logFilePath, chunk, 'utf8');
      }
    } catch {
      // Ignore disk write errors
    } finally {
      this.flushInFlight = false;
    }
  }

  flushSync(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (!this.logFilePath || this.pendingLines.length === 0) return;
    const chunk = this.pendingLines.splice(0).join('');
    try {
      appendFileSync(this.logFilePath, chunk, 'utf8');
    } catch {
      // Ignore disk write errors
    }
  }

  dispose(): void {
    this.flushSync();
  }

  log(source: DebugLogSource, level: DebugLogLevel, message: string, details?: string): DebugLogEntry {
    const safeMsg = truncateText(redactUrlForLogs(message), MAX_MESSAGE_LEN);
    const safeDetails = details
      ? truncateText(redactUrlForLogs(details), MAX_DETAILS_LEN)
      : undefined;

    const entry: DebugLogEntry = {
      id: this.nextId++,
      ts: Date.now(),
      source,
      level,
      message: safeMsg,
      ...(safeDetails ? { details: safeDetails } : {}),
    };

    this.entries.push(entry);
    if (this.entries.length > MAX_IN_MEMORY_ENTRIES) {
      this.entries.splice(0, this.entries.length - MAX_IN_MEMORY_ENTRIES);
    }

    if (this.logFilePath) {
      const line = `[${new Date(entry.ts).toISOString()}] [${entry.source.toUpperCase()}][${entry.level.toUpperCase()}] ${entry.message}${entry.details ? ` | ${entry.details}` : ''}\n`;
      this.pendingLines.push(line);
      if (level === 'error') {
        this.flushSync();
      } else {
        this.scheduleFlush();
      }
    }

    return entry;
  }

  markPlayerRouteEntered(ts = Date.now()): void {
    this.lastPlayerRouteAt = ts;
  }

  startLoadTrace(params: {
    loadId: number;
    label: string;
    mode: string;
    startOffsetSec?: number;
    prewarmHit?: boolean;
  }): LoadTimingTrace {
    const now = Date.now();
    const routeGap =
      this.lastPlayerRouteAt > 0 && now - this.lastPlayerRouteAt >= 0 && now - this.lastPlayerRouteAt <= 30_000
        ? now - this.lastPlayerRouteAt
        : undefined;
    this.lastPlayerRouteAt = 0;

    // Mark any prior still-loading trace as aborted
    if (this.activeLoadId !== null && this.activeLoadId !== params.loadId) {
      const prev = this.loadTraces.find((t) => t.loadId === this.activeLoadId);
      if (prev && prev.status === 'loading') {
        prev.status = 'aborted';
        prev.totalMs = Math.max(0, now - prev.startedAt);
      }
    }

    const trace: LoadTimingTrace = {
      loadId: params.loadId,
      label: truncateText(redactUrlForLogs(params.label), 140),
      mode: params.mode,
      startedAt: now,
      status: 'loading',
      ...(params.prewarmHit !== undefined ? { prewarmHit: params.prewarmHit } : {}),
      ...(params.startOffsetSec !== undefined && params.startOffsetSec > 0
        ? { startOffsetSec: params.startOffsetSec }
        : {}),
      ...(routeGap !== undefined ? { routeToLoadfileMs: routeGap } : {}),
      phases: [],
    };

    this.loadTraces.push(trace);
    if (this.loadTraces.length > MAX_LOAD_TRACES) {
      this.loadTraces.splice(0, this.loadTraces.length - MAX_LOAD_TRACES);
    }
    this.activeLoadId = params.loadId;
    return trace;
  }

  private resolveTrace(loadId?: number): LoadTimingTrace | undefined {
    const id = loadId ?? this.activeLoadId;
    if (id === null || id === undefined) return undefined;
    for (let i = this.loadTraces.length - 1; i >= 0; i--) {
      if (this.loadTraces[i].loadId === id) return this.loadTraces[i];
    }
    return undefined;
  }

  updateLoadTrace(
    patch: Partial<
      Pick<
        LoadTimingTrace,
        | 'mode'
        | 'prewarmHit'
        | 'cdnHost'
        | 'fileSizeBytes'
        | 'fileLoadedMs'
        | 'firstFrameMs'
        | 'totalMs'
        | 'status'
        | 'error'
      >
    >,
    loadId?: number,
  ): void {
    const trace = this.resolveTrace(loadId);
    if (!trace) return;
    if (patch.mode !== undefined) trace.mode = patch.mode;
    if (patch.prewarmHit !== undefined) trace.prewarmHit = patch.prewarmHit;
    if (patch.cdnHost !== undefined) trace.cdnHost = patch.cdnHost;
    if (patch.fileSizeBytes !== undefined) trace.fileSizeBytes = patch.fileSizeBytes;
    if (patch.fileLoadedMs !== undefined) trace.fileLoadedMs = patch.fileLoadedMs;
    if (patch.firstFrameMs !== undefined) trace.firstFrameMs = patch.firstFrameMs;
    if (patch.totalMs !== undefined) trace.totalMs = patch.totalMs;
    if (patch.status !== undefined) trace.status = patch.status;
    if (patch.error !== undefined) trace.error = truncateText(redactUrlForLogs(patch.error), 200);
  }

  recordLoadPhase(
    name: string,
    durationMs: number,
    detail?: string,
    loadId?: number,
  ): void {
    const trace = this.resolveTrace(loadId);
    if (!trace) return;
    const rounded = Math.max(0, Math.round(durationMs));
    const offsetMs = Math.max(0, Date.now() - trace.startedAt);
    const phase: LoadTimingPhase = {
      name,
      durationMs: rounded,
      offsetMs,
      ...(detail ? { detail: truncateText(redactUrlForLogs(detail), 180) } : {}),
    };
    trace.phases.push(phase);
    if (trace.phases.length > 24) {
      trace.phases.splice(24);
    }
  }

  getLoadTimings(): LoadTimingTrace[] {
    return this.loadTraces.map((t) => ({
      ...t,
      phases: t.phases.map((p) => ({ ...p })),
    }));
  }

  clear(): void {
    this.entries.length = 0;
    this.loadTraces.length = 0;
    this.activeLoadId = null;
    this.pendingLines.length = 0;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.logFilePath) {
      try {
        writeFileSync(
          this.logFilePath,
          `=== Stremio Enhanced Playback Debug Log Cleared (${new Date().toISOString()}) ===\n`,
          'utf8',
        );
      } catch {
        // Ignore
      }
    }
  }

  getEntries(limit = MAX_IN_MEMORY_ENTRIES): DebugLogEntry[] {
    if (limit >= this.entries.length) return [...this.entries];
    return this.entries.slice(this.entries.length - limit);
  }

  getStartedAt(): number {
    return this.startedAt;
  }
}
