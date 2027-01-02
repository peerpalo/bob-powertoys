import { describe, it, expect } from 'vitest';
import {
  parsePsTable,
  parsePowerShellJson,
  looksLikeAppProcess,
  appMainCandidates,
} from '../../src/desktop/processTree.js';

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
