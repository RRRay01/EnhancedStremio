import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { formatDiagnosticReport, redactUrlForLogs } from '../shared/debugFormat';
import type { DebugLogEntry, DebugLogLevel, DebugLogSource } from '../shared/types';

export { formatDiagnosticReport, redactUrlForLogs };

const MAX_IN_MEMORY_ENTRIES = 500;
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

  clear(): void {
    this.entries.length = 0;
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
