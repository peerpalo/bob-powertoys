/**
 * Desktop settings — the ONE reader for the IDE's User/settings.json from
 * inside the Electron main process: the SAME settings file the extension
 * reads through the vscode API, so there is exactly one configuration and
 * no desktop-specific files or keys.
 *
 * The public surface mirrors the vscode API the extension side uses:
 *
 *   getConfiguration('bob-powertoys').get<string>('inference.baseUrl', '')
 *
 * `get` returns the value when present and type-compatible with the
 * fallback, else the fallback. The file is read mtime-cached (re-read when
 * it changes, so settings edits apply without re-injection). Only
 * importable from the desktop modules bundled into out/desktop.js (electron
 * is external there); tests mock 'electron' and use configurationFrom().
 */

import { app } from 'electron';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Parse JSONC: strips `//` and `/* … *​/` comments (only outside strings) and
 * trailing commas, then JSON.parse. Returns undefined when the result is not
 * a JSON object or parsing fails.
 */
export function parseJsonc(text: string): Record<string, unknown> | undefined {
  let out = '';
  let inString = false;
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (inString) {
      out += c;
      if (c === '\\') {
        out += text[i + 1] ?? '';
        i += 2;
        continue;
      }
      if (c === '"') { inString = false; }
      i += 1;
      continue;
    }
    if (c === '"') { inString = true; out += c; i += 1; continue; }
    if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') { i += 1; }
      continue; // the newline itself is dropped — irrelevant to JSON
    }
    if (c === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) { i += 1; }
      i += 2;
      continue;
    }
    out += c;
    i += 1;
  }
  const cleaned = out.replace(/,(\s*[}\]])/g, '$1');
  try {
    const parsed: unknown = JSON.parse(cleaned);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch { /* fall through */ }
  return undefined;
}

let cache: { path: string; mtimeMs: number; settings: Record<string, unknown> | undefined } | undefined;

/** Parsed user settings, or undefined when unavailable. */
export function readUserSettings(): Record<string, unknown> | undefined {
  let settingsPath: string;
  try {
    settingsPath = join(app.getPath('userData'), 'User', 'settings.json');
  } catch {
    return undefined;
  }
  try {
    const st = statSync(settingsPath);
    if (cache && cache.path === settingsPath && cache.mtimeMs === st.mtimeMs) { return cache.settings; }
    const settings = parseJsonc(readFileSync(settingsPath, 'utf8'));
    cache = { path: settingsPath, mtimeMs: st.mtimeMs, settings };
    return settings;
  } catch {
    return cache?.settings;
  }
}

/** A vscode-style configuration section over a settings object. */
export interface ConfigurationSection {
  get<T>(key: string, fallback: T): T;
  get<T>(key: string): T | undefined;
}

/**
 * Build a configuration section over parsed settings — pure, and the test
 * entry point for value semantics. Keys are `<section>.<key>` in the file,
 * resolved exactly like `vscode.workspace.getConfiguration(section).get(key)`.
 */
export function configurationFrom(settings: Record<string, unknown> | undefined, section: string): ConfigurationSection {
  return {
    get<T>(key: string, fallback?: T): T | undefined {
      const value = settings?.[`${section}.${key}`];
      if (value === undefined) { return fallback; }
      if (fallback !== undefined && typeof value !== typeof fallback) { return fallback; }
      return value as T;
    },
  } as ConfigurationSection;
}

/** The vscode-mirror reader over the shared User/settings.json. */
export function getConfiguration(section: string): ConfigurationSection {
  return configurationFrom(readUserSettings(), section);
}
