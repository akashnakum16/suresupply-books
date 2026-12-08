// Plain-text error log: <dataDir>/logs/books-YYYY-MM-DD.log, one line per event, 30 days kept.
import path from 'node:path';
import { appendFileSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { localDate } from './backup.js';

export type LogLevel = 'info' | 'warn' | 'error';

export interface BooksLog {
  dir: string;
  write(level: LogLevel, source: string, message: string, detail?: unknown): void;
  file(): string;
}

const KEEP_DAYS = 30;

function stringify(detail: unknown): string {
  if (detail === undefined) return '';
  if (detail instanceof Error) return ` | ${detail.stack ?? detail.message}`;
  try {
    return ` | ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
  } catch {
    return ` | ${String(detail)}`;
  }
}

export function createLog(dir: string | null): BooksLog {
  let pruned = false;
  const file = () => (dir ? path.join(dir, `books-${localDate()}.log`) : '');
  return {
    dir: dir ?? '',
    file,
    write(level, source, message, detail) {
      const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${source}] ${message}${stringify(detail)}`.replace(/\r?\n/g, '\n    ');
      if (level === 'error') console.error(line);
      if (!dir) return;
      try {
        mkdirSync(dir, { recursive: true });
        appendFileSync(file(), line + '\n');
        if (!pruned) {
          pruned = true;
          const logs = readdirSync(dir).filter((f) => /^books-\d{4}-\d{2}-\d{2}\.log$/.test(f)).sort();
          for (const f of logs.slice(0, Math.max(0, logs.length - KEEP_DAYS))) unlinkSync(path.join(dir, f));
        }
      } catch {
        /* logging must never break the app */
      }
    },
  };
}

export const nullLog = createLog(null);
