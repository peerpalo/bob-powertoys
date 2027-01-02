/**
 * Cross-platform process tree inspection — finds the app's Electron MAIN
 * process from inside the extension host. Windows, macOS and Linux.
 *
 * The main process is an ancestor of the extension host; it is identified by
 * walking the parent chain and keeping the processes that look like this app
 * (name contains "ibm bob" / "electron" / our own executable name). The
 * topmost such ancestor is the main process; lower ones (shared process,
 * helpers) are kept as fallback candidates — the injector verifies the real
 * main via process.type === 'browser' before importing anything.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface ProcInfo {
  pid: number;
  ppid: number;
  /** Process name — exe name on Windows, full executable path or comm on POSIX. */
  name: string;
}

export type ProcessMap = Map<number, ProcInfo>;

/** Parse `ps -axo pid=,ppid=,comm=` output (macOS gives full paths, Linux short comm). */
export function parsePsTable(text: string): ProcessMap {
  const map: ProcessMap = new Map();
  for (const line of text.split('\n')) {
    // greedy name capture + trim — the lazy (.+?)\s*$ form backtracks super-linearly
    const m = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!m) { continue; }
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid) || pid <= 0) { continue; }
    map.set(pid, { pid, ppid, name: m[3].trim() });
  }
  return map;
}

/** Parse PowerShell `Get-CimInstance Win32_Process | ConvertTo-Json` output (object or array). */
export function parsePowerShellJson(text: string): ProcessMap {
  const map: ProcessMap = new Map();
  let json: unknown;
  try { json = JSON.parse(text); } catch { return map; }
  const entries = Array.isArray(json) ? json : [json];
  for (const e of entries) {
    const rec = e as Record<string, unknown> | null;
    const pid = Number(rec?.ProcessId);
    const ppid = Number(rec?.ParentProcessId);
    const name = rec?.Name;
    if (!Number.isInteger(pid) || !Number.isInteger(ppid) || pid <= 0) { continue; }
    map.set(pid, { pid, ppid, name: typeof name === 'string' ? name : '' });
  }
  return map;
}

/** Enumerate all processes, once. PowerShell on Windows, `ps` on macOS/Linux. */
export async function buildProcessMap(): Promise<ProcessMap> {
  if (process.platform === 'win32') {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command',
        'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name | ConvertTo-Json -Compress'],
      { timeout: 15000, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
    );
    return parsePowerShellJson(stdout);
  }
  const { stdout } = await execFileAsync('ps', ['-axo', 'pid=,ppid=,comm='], { timeout: 15000 });
  return parsePsTable(stdout);
}

/** True when a process name plausibly belongs to this app (main, shared or helper). */
export function looksLikeAppProcess(name: string, execPathBasename: string): boolean {
  const n = (name ?? '').trim().toLowerCase();
  if (!n) { return false; }
  if (n.includes('ibm bob') || n.includes('electron')) { return true; }
  const base = (execPathBasename ?? '').trim().toLowerCase();
  return base.length >= 4 && n.includes(base);
}

/**
 * Ancestors of `firstAncestorPid` that look like this app, ordered topmost
 * (main process) first. The walk is capped and cycle-safe.
 */
export function appMainCandidates(map: ProcessMap, firstAncestorPid: number, execPathBasename: string): number[] {
  const found: number[] = [];
  const visited = new Set<number>();
  let cur = firstAncestorPid;
  for (let hops = 0; Number.isInteger(cur) && cur > 0 && hops < 15; hops++) {
    if (visited.has(cur)) { break; }
    visited.add(cur);
    const info = map.get(cur);
    if (!info) { break; }
    if (looksLikeAppProcess(info.name, execPathBasename)) { found.push(cur); }
    cur = info.ppid;
  }
  return found.reverse();
}
