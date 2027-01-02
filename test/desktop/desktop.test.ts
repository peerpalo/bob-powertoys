import { describe, it, expect } from 'vitest';
import {
  parseJsonc,
  readUserSettings,
  configurationFrom,
  getConfiguration,
} from '../../src/desktop/settings.js';
import {
  parsePsTable,
  parsePowerShellJson,
  looksLikeAppProcess,
  appMainCandidates,
} from '../../src/desktop/processTree.js';
import {
  buildIdentityExpression,
  buildInjectExpression,
} from '../../src/desktop/injector.js';

describe('parseJsonc', () => {
  it('parses plain JSON', () => {
    expect(parseJsonc('{"a":1}')).toEqual({ a: 1 });
  });
  it('parses line and block comments outside strings', () => {
    expect(parseJsonc('{\n  // comment\n  "a": 1, /* block\n  comment */ "b": 2\n}')).toEqual({ a: 1, b: 2 });
  });
  it('parses trailing commas (the real User/settings.json has them)', () => {
    expect(parseJsonc('{ "a": [1, 2,], "b": { "c": 3, }, }')).toEqual({ a: [1, 2], b: { c: 3 } });
  });
  it('does not treat // inside strings as a comment', () => {
    expect(parseJsonc('{"url":"http://127.0.0.1:8000/v1"}')).toEqual({ url: 'http://127.0.0.1:8000/v1' });
  });
  it('keeps escaped quotes intact', () => {
    expect(parseJsonc('{"s":"a \\"b\\" // not a comment"}')).toEqual({ s: 'a "b" // not a comment' });
  });
  it('returns undefined for non-object or broken input', () => {
    expect(parseJsonc('[1,2]')).toBeUndefined();
    expect(parseJsonc('not json at all')).toBeUndefined();
    expect(parseJsonc('')).toBeUndefined();
  });
});

describe('configurationFrom (vscode-shaped reader)', () => {
  it('reads dotted keys from the section, like vscode', () => {
    const config = configurationFrom({
      'bob-powertoys.inference.baseUrl': ' http://x/y ',
      'bob-powertoys.inference.model': 'm',
      'bob-powertoys.mcpApps.enabled': true,
    }, 'bob-powertoys');
    expect(config.get('inference.baseUrl', '')).toBe(' http://x/y ');
    expect(config.get('inference.model', '')).toBe('m');
    expect(config.get('mcpApps.enabled', false)).toBe(true);
  });
  it('falls back when the key is missing or has the wrong type', () => {
    const config = configurationFrom({ 'bob-powertoys.k': 'yes' }, 'bob-powertoys');
    expect(config.get('missing', 'fb')).toBe('fb');
    expect(config.get('k', false)).toBe(false);            // string value, boolean fallback
  });
  it('returns undefined without a fallback', () => {
    const config = configurationFrom({}, 'bob-powertoys');
    expect(config.get('missing')).toBeUndefined();
  });
  it('getConfiguration over a missing file yields fallbacks', () => {
    const config = getConfiguration('bob-powertoys');     // mocked electron → nonexistent path
    expect(config.get('inference.baseUrl', '')).toBe('');
    expect(config.get('mcpApps.enabled', false)).toBe(false);
  });
});

describe('readUserSettings', () => {
  it('returns undefined (not a throw) when the settings file does not exist', () => {
    expect(readUserSettings()).toBeUndefined();   // mocked electron → nonexistent path
  });
});

describe('parsePsTable', () => {
  it('parses macOS-style rows (full executable paths with spaces)', () => {
    const map = parsePsTable([
      ' 1234  4321 /Applications/IBM Bob - Insiders.app/Contents/MacOS/Electron',
      ' 2345  1234 IBM Bob - Insiders Helper (Plugin)',
      ' 9999     1 /usr/sbin/syslogd',
    ].join('\n'));
    expect(map.get(1234)).toEqual({ pid: 1234, ppid: 4321, name: '/Applications/IBM Bob - Insiders.app/Contents/MacOS/Electron' });
    expect(map.get(2345)?.name).toBe('IBM Bob - Insiders Helper (Plugin)');
    expect(map.size).toBe(3);
  });
  it('parses linux-style short comm names', () => {
    const map = parsePsTable(' 1234      1 bob-insid\n 2345   1234 electron');
    expect(map.get(1234)?.name).toBe('bob-insid');
    expect(map.get(2345)?.ppid).toBe(1234);
  });
  it('skips malformed rows and invalid pids', () => {
    const map = parsePsTable('garbage\n   -1    2 x\n  abc  2 x');
    expect(map.size).toBe(0);
  });
});

describe('parsePowerShellJson', () => {
  it('parses an array of processes', () => {
    const map = parsePowerShellJson(JSON.stringify([
      { ProcessId: 100, ParentProcessId: 50, Name: 'IBM Bob - Insiders.exe' },
      { ProcessId: 200, ParentProcessId: 100, Name: 'IBM Bob - Insiders.exe' },
    ]));
    expect(map.get(200)).toEqual({ pid: 200, ppid: 100, name: 'IBM Bob - Insiders.exe' });
  });
  it('parses a single object (ConvertTo-Json with one row)', () => {
    const map = parsePowerShellJson(JSON.stringify({ ProcessId: 100, ParentProcessId: 50, Name: 'x.exe' }));
    expect(map.get(100)?.ppid).toBe(50);
  });
  it('returns an empty map on broken JSON', () => {
    expect(parsePowerShellJson('not json').size).toBe(0);
  });
});

describe('looksLikeAppProcess', () => {
  const base = 'IBM Bob - Insiders.exe';
  it('matches app names on every platform', () => {
    expect(looksLikeAppProcess('IBM Bob - Insiders.exe', base)).toBe(true);
    expect(looksLikeAppProcess('/Applications/IBM Bob - Insiders.app/Contents/MacOS/Electron', 'Electron')).toBe(true);
    expect(looksLikeAppProcess('electron', 'whatever')).toBe(true);
  });
  it('matches by our own executable basename', () => {
    expect(looksLikeAppProcess('bob-insiders', 'bob-insiders')).toBe(true);
  });
  it('rejects unrelated processes and empty names', () => {
    expect(looksLikeAppProcess('explorer.exe', base)).toBe(false);
    expect(looksLikeAppProcess('', base)).toBe(false);
    expect(looksLikeAppProcess('node', 'short')).toBe(false);  // base < 4 chars never matches
  });
});

describe('appMainCandidates', () => {
  const base = 'IBM Bob - Insiders.exe';
  function mapOf(entries: Array<[number, number, string]>): Map<number, { pid: number; ppid: number; name: string }> {
    return new Map(entries.map(([pid, ppid, name]) => [pid, { pid, ppid, name }]));
  }

  it('returns ancestors that look like the app, topmost (main) first', () => {
    // ext host (5000, not in walk start) → shared (6000) → main (7000) → explorer (1)
    const map = mapOf([
      [6000, 7000, 'IBM Bob - Insiders.exe'],
      [7000, 1, 'IBM Bob - Insiders.exe'],
      [1, 0, 'explorer.exe'],
    ]);
    expect(appMainCandidates(map, 6000, base)).toEqual([7000, 6000]);
  });
  it('walks past non-app ancestors and keeps topmost-first order', () => {
    // shared (6000) → shell (6500, unrelated name) → main (7000) → init (1, not in map)
    const map = mapOf([
      [6000, 6500, 'IBM Bob - Insiders.exe'],
      [6500, 7000, 'pwsh.exe'],
      [7000, 1, 'IBM Bob - Insiders.exe'],
    ]);
    expect(appMainCandidates(map, 6000, base)).toEqual([7000, 6000]);
  });
  it('stops at missing pids and caps cycles', () => {
    const map = mapOf([[6000, 99999, 'IBM Bob - Insiders.exe']]);
    expect(appMainCandidates(map, 6000, base)).toEqual([6000]);
    const cyclic = new Map<number, { pid: number; ppid: number; name: string }>();
    cyclic.set(6000, { pid: 6000, ppid: 7000, name: 'IBM Bob - Insiders.exe' });
    cyclic.set(7000, { pid: 7000, ppid: 6000, name: 'IBM Bob - Insiders.exe' });
    expect(appMainCandidates(cyclic, 6000, base)).toEqual([7000, 6000]);
  });
  it('returns nothing when no ancestor looks like the app', () => {
    const map = mapOf([[6000, 1, 'zsh'], [1, 0, 'launchd']]);
    expect(appMainCandidates(map, 6000, base)).toEqual([]);
  });
});

describe('injector expressions', () => {
  it('identity expression reports pid, type and the marker', () => {
    const expr = buildIdentityExpression();
    const value = eval(expr);  // pure, self-contained
    expect(value).toEqual({ pid: process.pid, type: 'node', marker: false });
  });
  it('inject expression loads via mainModule.require with an import fallback', () => {
    const loaderPath = 'C:\\dir with space\\loader.cjs';
    const expr = buildInjectExpression(loaderPath, 'file:///C:/dir%20with%20space/loader.cjs');
    expect(expr).toContain('__bobPtDesktopLoader');
    expect(expr).toContain('process.mainModule.require');
    expect(expr).toContain(JSON.stringify(loaderPath));   // JSON-escaped absolute path
    expect(expr).toContain('"file:///C:/dir%20with%20space/loader.cjs"');
    expect(expr).toContain('already: true');
    expect(expr).toContain('errors.join');
    expect(expr.trim().startsWith('(async () => {')).toBe(true);
  });
});
