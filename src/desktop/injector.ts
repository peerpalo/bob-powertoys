/**
 * Desktop loader injection — delivers the PowerToys desktop loader into the
 * app's ELECTRON MAIN process, where Bob Desktop's harness runs (embedded:
 * out/mainImpl.js imports bob-desktop/main/runtime.mjs into it).
 *
 * No new commands, no vendor file changes, one shared config. At extension
 * activation we:
 *   1. find the main process (VSCODE_PID env, else the topmost app-looking
 *      ancestor of the extension host — cross-platform process table),
 *   2. activate its Node inspector (process._debugProcess — SIGUSR1
 *      semantics on macOS/Linux, the internal Windows mechanism; verified
 *      empirically on all entry points),
 *   3. connect over the inspector WebSocket and Runtime.evaluate ONE dynamic
 *      import of out/desktop.js,
 *   4. the loader sets a global marker (idempotence), wraps globalThis.fetch
 *      (the desktop gateway client bottoms out there, call-time lookup) and
 *      closes the inspector behind us.
 *
 * The loader reads the SAME settings as the extension (User/settings.json,
 * bob-powertoys.inference.*) — no separate configuration anywhere.
 *
 * Everything here is fail-soft: any problem is logged and never disturbs
 * activation. Injection requires the extension host to be running, so a
 * desktop-only session is covered the moment a workbench window opens in the
 * same app instance (late-binding: the fetch wrapper covers all requests
 * from then on).
 */

import * as vscode from 'vscode';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { logger } from '../logger.js';
import { appMainCandidates, buildProcessMap, looksLikeAppProcess, type ProcessMap } from './processTree.js';

/** Inspector port range Node uses when activated (9229 + retries). */
const INSPECTOR_PORTS = [9229, 9230, 9231, 9232, 9233, 9234, 9235, 9236, 9237, 9238];
const PROBE_TIMEOUT_MS = 350;
const IDENTITY_TIMEOUT_MS = 4000;
const IMPORT_TIMEOUT_MS = 10000;
/** How long to wait for the inspector to come up after _debugProcess. */
const ACTIVATION_WAIT_MS = 4000;
/** How many candidate processes to try (main first, then shared/helpers). */
const MAX_CANDIDATES = 3;

/** Marker the loader sets; also the idempotence flag for re-activations. */
const MARKER = '__bobPtDesktopLoader';

/** Main-process pid we successfully injected into (this extension-host lifetime). */
let injectedPid: number | undefined;

/** Entry point — fire-and-forget, never throws. Gated by desktopEnabled()
 * (utils.ts) at the call site in extension.ts. */
export async function injectDesktopLoader(context: vscode.ExtensionContext): Promise<void> {
  if (injectedPid) { return; }
  try {
    const loaderPath = path.join(context.extensionPath, 'out', 'desktop.js');
    const loaderUrl = pathToFileURL(loaderPath).href;
    const candidates = await findCandidates();
    if (candidates.length === 0) {
      logger.log('Desktop: no Bob main process found in this app instance — nothing to inject');
      return;
    }
    for (const pid of candidates.slice(0, MAX_CANDIDATES)) {
      const result = await tryInject(pid, loaderPath, loaderUrl);
      if (result === 'injected' || result === 'already') {
        injectedPid = pid;
        return;
      }
      // 'wrong-process' (shared/helper) or 'failed' — try the next candidate
    }
    logger.warn('Desktop: injection failed for all candidate processes (see messages above)');
  } catch (e) {
    logger.warn('Desktop: injection failed', e);
  }
}

// ─── Candidate discovery ──────────────────────────────────────────────────────

/**
 * Processes that may be the app's main process, best first: the VSCODE_PID
 * the main process stamps into every child's environment, then the app-looking
 * ancestors of the extension host (topmost first).
 */
async function findCandidates(): Promise<number[]> {
  let map: ProcessMap;
  try {
    map = await buildProcessMap();
  } catch (e) {
    logger.warn('Desktop: could not enumerate the process table', e);
    return [];
  }
  const execBase = path.basename(process.execPath);
  const out: number[] = [];
  const envPid = Number(process.env.VSCODE_PID);
  if (Number.isInteger(envPid) && envPid > 0 && envPid !== process.pid) {
    const info = map.get(envPid);
    if (info && looksLikeAppProcess(info.name, execBase)) { out.push(envPid); }
  }
  for (const pid of appMainCandidates(map, process.ppid, execBase)) {
    if (!out.includes(pid)) { out.push(pid); }
  }
  logger.log(`Desktop: injection candidates: ${out.join(', ') || '(none)'}`);
  return out;
}

// ─── Inspector plumbing ───────────────────────────────────────────────────────

interface Identity { pid: number; type: string; marker: boolean }
interface InspectorTarget { wsUrl: string }
type EvaluateResult = { value?: unknown; error?: string };
type InjectResult = 'injected' | 'already' | 'wrong-process' | 'failed';

/** Expression that identifies the process without side effects. */
export function buildIdentityExpression(): string {
  return `(() => ({ pid: process.pid, `
    + `type: typeof process.type === 'string' ? process.type : 'node', `
    + `marker: !!globalThis.${MARKER} }))()`;
}

/**
 * Expression that loads the loader. Dynamic import() does not work from
 * inspector-evaluated code ("A dynamic import callback was not specified"),
 * so the primary route is process.mainModule.require — the main process
 * boots through a CJS entry, whose require() accepts absolute paths and
 * resolves 'electron' as an Electron builtin. import() is kept as a
 * fallback for future-proofing.
 */
export function buildInjectExpression(loaderPath: string, loaderUrl: string): string {
  return `(async () => {\n`
    + `  if (globalThis.${MARKER}) { return { ok: true, already: true }; }\n`
    + `  const errors = [];\n`
    + `  try {\n`
    + `    const req = process.mainModule && process.mainModule.require;\n`
    + `    if (typeof req === 'function') {\n`
    + `      req(${JSON.stringify(loaderPath)});\n`
    + `      return { ok: !!globalThis.${MARKER} };\n`
    + `    }\n`
    + `    errors.push('no process.mainModule.require');\n`
    + `  } catch (e) { errors.push('require: ' + String((e && e.message) || e)); }\n`
    + `  try {\n`
    + `    await import(${JSON.stringify(loaderUrl)});\n`
    + `    return { ok: !!globalThis.${MARKER} };\n`
    + `  } catch (e) { errors.push('import: ' + String((e && e.message) || e)); }\n`
    + `  return { ok: false, error: errors.join('; ') };\n`
    + `})()`;
}

/**
 * Find an inspector already listening for `pid`, optionally waiting for one
 * to appear (after _debugProcess). Inspectors belonging to other processes
 * (a dev server on 9229, a helper we did not target) are skipped — the
 * identity expression reports process.pid and we only accept a match.
 */
async function findInspectorFor(pid: number, waitMs = 0): Promise<{ wsUrl: string; identity: Identity } | undefined> {
  const deadline = Date.now() + waitMs;
  const tried = new Set<string>();
  for (;;) {
    for (const port of INSPECTOR_PORTS) {
      for (const target of await listInspectorTargets(port)) {
        if (tried.has(target.wsUrl)) { continue; }
        tried.add(target.wsUrl);
        const r = await evaluate(target.wsUrl, buildIdentityExpression(), IDENTITY_TIMEOUT_MS);
        const identity = r.value as Identity | undefined;
        if (!r.error && identity && identity.pid === pid) {
          return { wsUrl: target.wsUrl, identity };
        }
      }
    }
    if (Date.now() >= deadline) { return undefined; }
    await sleep(150);
  }
}

/** GET /json/list on one inspector port; empty when nothing is listening. */
async function listInspectorTargets(port: number): Promise<InspectorTarget[]> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: controller.signal });
    clearTimeout(timer);
    if (!response.ok) { return []; }
    const list = await response.json() as unknown;
    if (!Array.isArray(list)) { return []; }
    return list
      .map((t) => ({ wsUrl: (t as Record<string, unknown>)?.webSocketDebuggerUrl }))
      .filter((t): t is InspectorTarget => typeof t.wsUrl === 'string');
  } catch {
    return [];
  }
}

/**
 * Activate the inspector on a process. POSIX: SIGUSR1 semantics; Windows:
 * the internal mechanism — which DELIVERS the signal and then may throw
 * ("The parameter is incorrect" against the Electron main, observed
 * empirically) — so a throw here is never fatal; the caller always probes.
 */
function activateInspector(pid: number): void {
  const debugProcess = (process as unknown as Record<string, unknown>)._debugProcess;
  if (typeof debugProcess === 'function') {
    try {
      (debugProcess as (pid: number) => void).call(process, pid);
    } catch (e) {
      logger.log(`Desktop: _debugProcess(${pid}) threw (the signal may still have been delivered) — probing anyway`, e);
    }
    return;
  }
  if (process.platform !== 'win32') {
    try {
      process.kill(pid, 'SIGUSR1');
    } catch (e) {
      logger.warn(`Desktop: SIGUSR1 to ${pid} failed`, e);
    }
  }
}

/** One-shot CDP Runtime.evaluate over a WebSocket, with timeout. */
async function evaluate(wsUrl: string, expression: string, timeoutMs: number): Promise<EvaluateResult> {
  return new Promise<EvaluateResult>((resolve) => {
    let settled = false;
    const WebSocketCtor = (globalThis as unknown as Record<string, unknown>).WebSocket;
    if (typeof WebSocketCtor !== 'function') {
      resolve({ error: 'no WebSocket global in the extension host' });
      return;
    }
    const ws = new (WebSocketCtor as new (url: string) => WebSocket)(wsUrl);
    const done = (result: EvaluateResult): void => {
      if (settled) { return; }
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch { /* already closed */ }
      resolve(result);
    };
    const timer = setTimeout(() => done({ error: 'timeout' }), timeoutMs);
    ws.onopen = () => {
      ws.send(JSON.stringify({
        id: 1,
        method: 'Runtime.evaluate',
        params: { expression, awaitPromise: true, returnByValue: true },
      }));
    };
    ws.onmessage = (event: MessageEvent) => {
      try {
        const message = JSON.parse(typeof event.data === 'string' ? event.data : '') as {
          id?: number;
          result?: { result?: { value?: unknown }; exceptionDetails?: { text?: string; exception?: { description?: string } } };
        };
        if (message.id !== 1) { return; }
        const details = message.result?.exceptionDetails;
        if (details) {
          done({ error: details.exception?.description ?? details.text ?? 'evaluate exception' });
        } else {
          done({ value: message.result?.result?.value });
        }
      } catch {
        done({ error: 'malformed inspector message' });
      }
    };
    ws.onerror = () => done({ error: 'websocket error' });
    ws.onclose = () => done({ error: 'websocket closed' });
  });
}

// ─── Injection ────────────────────────────────────────────────────────────────

async function tryInject(pid: number, loaderPath: string, loaderUrl: string): Promise<InjectResult> {
  // An inspector may already be listening for this pid (ours from an earlier
  // activation, or a user-launched --inspect) — try it before activating one.
  let target = await findInspectorFor(pid);
  if (!target) {
    activateInspector(pid);
    target = await findInspectorFor(pid, ACTIVATION_WAIT_MS);
  }
  if (!target) {
    logger.warn(`Desktop: inspector did not open on pid ${pid}`);
    return 'failed';
  }

  const { identity, wsUrl } = target;
  if (identity.marker) {
    logger.log(`Desktop: loader already present in the app main process (pid ${pid})`);
    return 'already';
  }
  // Electron main process type is 'browser'; helpers/shared are not — never
  // import into anything else.
  if (identity.type !== 'browser') {
    logger.log(`Desktop: pid ${pid} is a "${identity.type}" process, not the main process — skipped`);
    return 'wrong-process';
  }

  const result = await evaluate(wsUrl, buildInjectExpression(loaderPath, loaderUrl), IMPORT_TIMEOUT_MS);
  if (result.error) {
    logger.warn(`Desktop: loader import into pid ${pid} failed: ${result.error}`);
    return 'failed';
  }
  const value = result.value as { ok?: boolean; already?: boolean; error?: string } | undefined;
  if (value?.ok) {
    if (value.already) {
      logger.log(`Desktop: loader already present in the app main process (pid ${pid})`);
      return 'already';
    }
    logger.log(`Desktop: loader injected into the app main process (pid ${pid})`);
    return 'injected';
  }
  logger.warn(`Desktop: loader failed to initialise in pid ${pid}: ${value?.error ?? 'unknown error'}`);
  return 'failed';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
