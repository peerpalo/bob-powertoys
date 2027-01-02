/**
 * The ONE logger for everything PowerToys — the extension host and the
 * desktop bundle import the same module and call the same object:
 *
 *   import { logger } from '../logger.js';   // or './logger.js'
 *   logger.debug('…'); logger.log('…'); logger.warn('…'); logger.error('…');
 *
 * Behavior:
 *   - console mirror in every process: `[PowerToys for Bob] <message>`
 *     (Developer Tools in the IDE, stdout in the app main process)
 *   - file append ONLY in the app's Electron main process: severity-tagged
 *     lines in ~/.bob/powertoys/desktop.log, capped at 1 MB, best-effort.
 *     That process has no Output channel — which is why the file exists;
 *     every other process (extension host, renderers) has a console, so
 *     they stay console-only.
 *
 * Levels: debug < info < warn < error. Records below the minimum are
 * dropped everywhere (no console, no file). The minimum is read once at
 * load from BOB_POWERTOYS_LOG_LEVEL — 'debug' to see verbose records,
 * 'warn'/'error' to silence the chatty ones; default 'info'. Env vars are
 * launch-time knobs: set them in the environment Bob starts with.
 * BOB_POWERTOYS_LOG overrides the file path.
 *
 * node builtins are required lazily INSIDE the file sink so this module
 * stays importable from every role of the desktop bundle, including the
 * browser role (src/desktop/chatAnchor.ts), where `require` doesn't exist.
 */

import { LOG_PREFIX } from './consts.js';

const LOG_MAX_BYTES = 1024 * 1024;

type Level = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';

const LEVEL_RANK: Record<Level, number> = { DEBUG: 10, INFO: 20, WARN: 30, ERROR: 40 };

/**
 * Minimum severity, from BOB_POWERTOYS_LOG_LEVEL (default 'info').
 * Unrecognized values fall back to 'info'.
 */
const minLevel: number = (() => {
  const raw = (typeof process !== 'undefined' ? process.env.BOB_POWERTOYS_LOG_LEVEL : undefined) ?? 'info';
  return LEVEL_RANK[raw.toUpperCase() as Level] ?? LEVEL_RANK.INFO;
})();

/**
 * True only in the app's Electron main process. The extension host runs
 * the same executable as plain Node (ELECTRON_RUN_AS_NODE), so its
 * process.type is undefined; renderer roles report 'renderer'.
 */
const isDesktopMain: boolean =
  typeof process !== 'undefined' && (process as { type?: string }).type === 'browser';

/** Best-effort inline rendering of extra args for the file line. */
function safeJson(value: unknown): string {
  try { return JSON.stringify(value) ?? String(value); } catch { return String(value); }
}

function appendToFile(level: Level, message: string, args: unknown[]): void {
  try {
    // Lazy requires: never executed at import time (see header).
    const fs = require('node:fs') as typeof import('node:fs');
    const { homedir } = require('node:os') as typeof import('node:os');
    const { join, dirname } = require('node:path') as typeof import('node:path');

    const logPath = process.env.BOB_POWERTOYS_LOG || join(homedir(), '.bob', 'powertoys', 'desktop.log');
    const suffix = args.length ? ` ${args.map(a => typeof a === 'string' ? a : safeJson(a)).join(' ')}` : '';
    const line = `${new Date().toISOString()} ${level.padEnd(5)} ${message}${suffix}\n`;
    fs.mkdirSync(dirname(logPath), { recursive: true });
    if (fs.existsSync(logPath) && fs.statSync(logPath).size > LOG_MAX_BYTES) {
      try { fs.truncateSync(logPath); } catch { /* best effort */ }
    }
    fs.appendFileSync(logPath, line);
  } catch { /* best effort */ }
}

function emit(level: Level, consoleFn: (...a: unknown[]) => void, msg: string, args: unknown[]): void {
  if (LEVEL_RANK[level] < minLevel) { return; }  // below the minimum: dropped everywhere
  try { consoleFn(`${LOG_PREFIX} ${msg}`, ...args); } catch { /* no stdout */ }
  if (isDesktopMain) { appendToFile(level, msg, args); }
}

export const logger = {
  // debug mirrors to console.log, not console.debug: once the level is
  // enabled the records should be visible everywhere (console.debug is
  // hidden behind the Verbose filter in Developer Tools).
  debug: (msg: string, ...args: unknown[]) => emit('DEBUG', console.log,   msg, args),
  log:   (msg: string, ...args: unknown[]) => emit('INFO',  console.log,   msg, args),
  warn:  (msg: string, ...args: unknown[]) => emit('WARN',  console.warn,  msg, args),
  error: (msg: string, ...args: unknown[]) => emit('ERROR', console.error, msg, args),
};
