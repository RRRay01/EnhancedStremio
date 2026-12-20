import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { formatDiagnosticReport, redactUrlForLogs } from '../shared/debugFormat';
import type {
  DebugLogEntry,
  DebugLogLevel,
  DebugLogSource,
  LoadTimingPhase,
  LoadTimingTrace,
  PreviousSessionInfo,
} from '../shared/types';

export { formatDiagnosticReport, redactUrlForLogs };

const MAX_IN_MEMORY_ENTRIES = 1000;
const MAX_LOAD_TRACES = 12;
const MAX_MESSAGE_LEN = 600;
const MAX_DETAILS_LEN = 2400;
const FLUSH_INTERVAL_MS = 50;
const FLUSH_BATCH_THRESHOLD = 16;
const MAX_ARCHIVED_LOGS = 15;
const PREVIOUS_LOG_TAIL_MAX_BYTES = 16 * 1024;
const PREVIOUS_LOG_TAIL_MAX_LINES = 80;

function truncateText(text: string, maxLen: number): string {
  const clean = text.replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 3)}...`;
}

function formatFileTimestamp(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
}

function readLogTail(filePath: string): string | undefined {
  try {
    const raw = readFileSync(filePath, 'utf8');
    if (!raw.trim()) return undefined;
    const clipped =
      raw.length > PREVIOUS_LOG_TAIL_MAX_BYTES
        ? raw.slice(raw.length - PREVIOUS_LOG_TAIL_MAX_BYTES)
        : raw;
    const lines = clipped.split(/\r?\n/).filter((l) => l.length > 0);
    if (lines.length === 0) return undefined;
    return lines.slice(-PREVIOUS_LOG_TAIL_MAX_LINES).join('\n');
  } catch {
    return undefined;
  }
}

export class PlaybackDiagnostics {
  private readonly logFilePath: string | null;
  private readonly logsDir: string | null;
  private readonly sentinelPath: string | null;
  private crashDumpsDir: string | null = null;
  private previousSession: PreviousSessionInfo | null = null;
  private cleanShutdownMarked = false;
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
      this.logsDir = join(userDataDir, 'logs');
      this.sentinelPath = join(userDataDir, 'session-active.json');
      try {
        mkdirSync(dirname(this.logFilePath), { recursive: true });
        mkdirSync(this.logsDir, { recursive: true });

        // Detect whether the previous session terminated unexpectedly (crash / OOM / killed)
        let prevCrashed = false;
        let prevStartedAt: number | undefined;
        if (existsSync(this.sentinelPath)) {
          prevCrashed = true;
          try {
            const rawSentinel = JSON.parse(readFileSync(this.sentinelPath, 'utf8')) as {
              startedAt?: unknown;
            };
            if (typeof rawSentinel.startedAt === 'number' && Number.isFinite(rawSentinel.startedAt)) {
              prevStartedAt = rawSentinel.startedAt;
            }
          } catch {
            // Corrupt sentinel still indicates unclean exit
          }
        }

        // Archive previous session's playback-debug.log BEFORE starting the new session log
        // so crash logs are NEVER deleted or overwritten on restart.
        let archivedPrevPath: string | null = null;
        if (existsSync(this.logFilePath)) {
          try {
            const st = statSync(this.logFilePath);
            if (st.size > 0) {
              const prefix = prevCrashed ? 'crash' : 'session';
              const stamp = formatFileTimestamp(st.mtimeMs || prevStartedAt || this.startedAt);
              let candidate = join(this.logsDir, `${prefix}-${stamp}.log`);
              let suffix = 1;
              while (existsSync(candidate) && suffix < 100) {
                candidate = join(this.logsDir, `${prefix}-${stamp}-${suffix++}.log`);
              }
              renameSync(this.logFilePath, candidate);
              archivedPrevPath = candidate;
              this.pruneArchivedLogs();
            }
          } catch {
            // If rename fails (e.g. file locked), try copying into logsDir so nothing is lost
            try {
              const prevContent = readFileSync(this.logFilePath, 'utf8');
              if (prevContent.trim()) {
                const prefix = prevCrashed ? 'crash' : 'session';
                const stamp = formatFileTimestamp(prevStartedAt || this.startedAt);
                const fallbackPath = join(this.logsDir, `${prefix}-${stamp}-${process.pid}.log`);
                writeFileSync(fallbackPath, prevContent, 'utf8');
                archivedPrevPath = fallbackPath;
                this.pruneArchivedLogs();
              }
            } catch {
              // Non-fatal
            }
          }
        }

        if (prevCrashed || archivedPrevPath) {
          this.previousSession = {
            crashed: prevCrashed,
            logFilePath: archivedPrevPath,
            ...(prevStartedAt !== undefined ? { startedAt: prevStartedAt } : {}),
            ...(archivedPrevPath ? { tail: readLogTail(archivedPrevPath) } : {}),
          };
        }

        // Mark this session as active; removed only on clean shutdown
        writeFileSync(
          this.sentinelPath,
          JSON.stringify({ startedAt: this.startedAt, pid: process.pid }),
          'utf8',
        );

        const headerLines = [
          `=== Stremio Enhanced Playback Debug Log (${new Date(this.startedAt).toISOString()}) pid=${process.pid} ===`,
        ];
        if (prevCrashed) {
          headerLines.push(
            `=== WARNING: Previous session ended unexpectedly (possible crash). Archived log: ${archivedPrevPath ?? 'unavailable'} ===`,
          );
        }
        writeFileSync(this.logFilePath, `${headerLines.join('\n')}\n`, 'utf8');
      } catch {
        // Non-fatal if log file cannot be written
      }
    } else {
      this.logFilePath = null;
      this.logsDir = null;
      this.sentinelPath = null;
    }
  }

  private pruneArchivedLogs(): void {
    if (!this.logsDir) return;
    try {
      const files = readdirSync(this.logsDir)
        .filter((f) => f.endsWith('.log'))
        .map((name) => {
          const fullPath = join(this.logsDir!, name);
          let mtimeMs = 0;
          try {
            mtimeMs = statSync(fullPath).mtimeMs;
          } catch {
            // Ignore
          }
          return { name, fullPath, mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);

      for (const extra of files.slice(MAX_ARCHIVED_LOGS)) {
        try {
          unlinkSync(extra.fullPath);
        } catch {
          // Ignore locked files
        }
      }
    } catch {
      // Ignore directory read errors
    }
  }

  getLogFilePath(): string | null {
    return this.logFilePath;
  }

  getLogsDir(): string | null {
    return this.logsDir;
  }

  setCrashDumpsDir(dir: string | null): void {
    this.crashDumpsDir = dir;
  }

  getCrashDumpsDir(): string | null {
    return this.crashDumpsDir;
  }

  getPreviousSessionInfo(): PreviousSessionInfo | null {
    return this.previousSession ? { ...this.previousSession } : null;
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

  /**
   * Synchronously records a crash/fatal event to the current log file AND writes a standalone
   * crash report file in `logs/` containing the stack trace and recent events.
   */
  recordCrash(kind: string, message: string, stackOrDetails?: string): string | null {
    const safeKind = truncateText(kind || 'crash', 64);
    const safeMsg = truncateText(redactUrlForLogs(message || 'Unknown error'), MAX_MESSAGE_LEN);
    const safeStack = stackOrDetails ? redactUrlForLogs(stackOrDetails) : undefined;
    this.log('system', 'error', `[CRASH:${safeKind}] ${safeMsg}`, safeStack);
    this.flushSync();

    if (!this.logsDir) return null;
    try {
      mkdirSync(this.logsDir, { recursive: true });
      const stamp = formatFileTimestamp(Date.now());
      let reportPath = join(this.logsDir, `crash-report-${stamp}.log`);
      let suffix = 1;
      while (existsSync(reportPath) && suffix < 100) {
        reportPath = join(this.logsDir, `crash-report-${stamp}-${suffix++}.log`);
      }
      const recent = this.entries.slice(-200);
      const reportLines: string[] = [
        `=== Stremio Enhanced Crash Report (${new Date().toISOString()}) ===`,
        `Kind: ${safeKind}`,
        `PID: ${process.pid} | Platform: ${process.platform}/${process.arch} | Node: ${process.version}`,
        `Message: ${safeMsg}`,
      ];
      if (safeStack) {
        reportLines.push('');
        reportLines.push('--- Stack / Details ---');
        reportLines.push(safeStack);
      }
      reportLines.push('');
      reportLines.push(`--- Last ${recent.length} Events ---`);
      for (const e of recent) {
        reportLines.push(
          `[${new Date(e.ts).toISOString()}] [${e.source.toUpperCase()}][${e.level.toUpperCase()}] ${e.message}${e.details ? ` | ${e.details}` : ''}`,
        );
      }
      writeFileSync(reportPath, `${reportLines.join('\n')}\n`, 'utf8');
      this.pruneArchivedLogs();
      return reportPath;
    } catch {
      return null;
    }
  }

  /**
   * Marks this session as cleanly shutting down and removes the active-session sentinel so the
   * next startup does not falsely flag this run as a crash.
   */
  markCleanShutdown(): void {
    if (this.cleanShutdownMarked) return;
    this.cleanShutdownMarked = true;
    this.log('system', 'info', 'Clean shutdown initiated');
    this.flushSync();
    if (this.sentinelPath) {
      try {
        if (existsSync(this.sentinelPath)) {
          unlinkSync(this.sentinelPath);
        }
      } catch {
        // Ignore
      }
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
      if (level === 'error' || level === 'warn') {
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
