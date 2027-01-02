import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * Injector tests, two layers:
 *  - the pure expression builders (evaluated in-process)
 *  - the injection flow: candidate discovery (mocked process table), the
 *    inspector probe (mocked fetch), the CDP evaluate (a fake WebSocket
 *    that answers on microtasks), and inspector activation (_debugProcess
 *    / SIGUSR1). Waits (inspector activation, evaluate timeouts) run on
 *    fake timers.
 */

vi.mock('../../src/desktop/processTree.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  buildProcessMap: vi.fn(),
  appMainCandidates: vi.fn(),
}));

import { buildIdentityExpression, buildInjectExpression } from '../../src/desktop/injector.js';

// ─── harness ──────────────────────────────────────────────────────────────────

const MAIN_PID = 4242;

type WsMode = 'normal' | 'error' | 'close' | 'malformed' | 'silent' | 'wrong-id' | 'inject-exception';
let wsMode: WsMode = 'normal';
let identityValue: { pid: number; type: string; marker: boolean } = { pid: MAIN_PID, type: 'browser', marker: false };
let injectValue: unknown = { ok: true };
let inspectorTargets: unknown[] = [{ webSocketDebuggerUrl: 'ws://fake/target' }];

class FakeWebSocket {
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  sent: string[] = [];
  closed = false;
  constructor(public url: string) {
    queueMicrotask(() => this.onopen?.());
  }
  send(data: string): void {
    this.sent.push(data);
    if (wsMode === 'silent') { return; }
    if (wsMode === 'error') { queueMicrotask(() => this.onerror?.()); return; }
    if (wsMode === 'close') { queueMicrotask(() => this.onclose?.()); return; }
    const deliver = (payload: string): void => queueMicrotask(() => this.onmessage?.({ data: payload }));
    if (wsMode === 'malformed') { deliver('not json'); return; }
    if (wsMode === 'wrong-id') { deliver(JSON.stringify({ id: 2, result: {} })); }
    const isIdentity = data.includes('process.pid');
    if (wsMode === 'inject-exception' && !isIdentity) {
      deliver(JSON.stringify({ id: 1, result: { exceptionDetails: { text: 'boom', exception: { description: 'Error: boom desc' } } } }));
      return;
    }
    deliver(JSON.stringify({ id: 1, result: { result: { value: isIdentity ? identityValue : injectValue } } }));
  }
  close(): void { this.closed = true; }
}

const fetchMock = vi.fn(async () => ({ ok: true, json: async () => inspectorTargets }));
const realDebugProcess = (process as unknown as Record<string, unknown>)._debugProcess;
const realPlatform = process.platform;
const debugProcessMock = vi.fn();
const killMock = vi.fn(() => true);

let logSpy: any, warnSpy: any;

async function freshInjector() {
  vi.resetModules();
  const pt: any = await import('../../src/desktop/processTree.js');
  const inj: any = await import('../../src/desktop/injector.js');
  return { pt, inj };
}

const ctx = () => ({ extensionPath: '/ext' }) as any;
const callsOf = (spy: any) => spy.mock.calls.map((c: unknown[]) => String(c[0]));
const logged = (spy: any, text: string) => callsOf(spy).some(s => s.includes(text));

beforeEach(() => {
  wsMode = 'normal';
  identityValue = { pid: MAIN_PID, type: 'browser', marker: false };
  injectValue = { ok: true };
  inspectorTargets = [{ webSocketDebuggerUrl: 'ws://fake/target' }];
  delete process.env.VSCODE_PID;
  (process as unknown as Record<string, unknown>)._debugProcess = debugProcessMock;
  debugProcessMock.mockReset().mockImplementation(() => {});
  killMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('WebSocket', FakeWebSocket);
  fetchMock.mockClear();
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  (process as unknown as Record<string, unknown>)._debugProcess = realDebugProcess;
  Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
});

// ─── expression builders (unchanged) ─────────────────────────────────────────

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

// ─── candidate discovery ──────────────────────────────────────────────────────

describe('injectDesktopLoader candidate discovery', () => {
  it('injects into the main process found via VSCODE_PID', async () => {
    const { pt, inj } = await freshInjector();
    process.env.VSCODE_PID = String(MAIN_PID);
    pt.buildProcessMap.mockResolvedValue(new Map([[MAIN_PID, { pid: MAIN_PID, ppid: 1, name: 'electron' }]]));
    pt.appMainCandidates.mockReturnValue([]);

    await inj.injectDesktopLoader(ctx());
    expect(logged(logSpy, `loader injected into the app main process (pid ${MAIN_PID})`)).toBe(true);
  });

  it('rejects a non-app VSCODE_PID and falls back to the ancestors', async () => {
    const { pt, inj } = await freshInjector();
    process.env.VSCODE_PID = '999';
    pt.buildProcessMap.mockResolvedValue(new Map([[999, { pid: 999, ppid: 1, name: 'explorer.exe' }]]));
    pt.appMainCandidates.mockReturnValue([MAIN_PID]);

    await inj.injectDesktopLoader(ctx());
    expect(logged(logSpy, `loader injected into the app main process (pid ${MAIN_PID})`)).toBe(true);
  });

  it('ignores an invalid VSCODE_PID', async () => {
    const { pt, inj } = await freshInjector();
    process.env.VSCODE_PID = 'not-a-number';
    pt.buildProcessMap.mockResolvedValue(new Map());
    pt.appMainCandidates.mockReturnValue([MAIN_PID]);

    await inj.injectDesktopLoader(ctx());
    expect(logged(logSpy, `loader injected into the app main process (pid ${MAIN_PID})`)).toBe(true);
  });

  it('does nothing when no candidate is found (empty process table, failed enumeration)', async () => {
    const { pt, inj } = await freshInjector();
    pt.buildProcessMap.mockResolvedValue(new Map());
    pt.appMainCandidates.mockReturnValue([]);
    await inj.injectDesktopLoader(ctx());
    expect(logged(logSpy, 'no Bob main process found in this app instance')).toBe(true);

    pt.buildProcessMap.mockRejectedValue(new Error('ps failed'));
    await inj.injectDesktopLoader(ctx());
    expect(logged(warnSpy, 'could not enumerate the process table')).toBe(true);
  });
});

// ─── injection outcomes ───────────────────────────────────────────────────────

describe('injectDesktopLoader outcomes', () => {
  it('is idempotent: a second activation does not inject again', async () => {
    const { pt, inj } = await freshInjector();
    pt.buildProcessMap.mockResolvedValue(new Map());
    pt.appMainCandidates.mockReturnValue([MAIN_PID]);
    await inj.injectDesktopLoader(ctx());
    expect(logged(logSpy, `loader injected into the app main process (pid ${MAIN_PID})`)).toBe(true);

    await inj.injectDesktopLoader(ctx());
    const injections = callsOf(logSpy).filter(s => s.includes('loader injected into the app main process'));
    expect(injections).toHaveLength(1);
  });

  it('recognises an already-present loader via the identity marker', async () => {
    const { pt, inj } = await freshInjector();
    pt.buildProcessMap.mockResolvedValue(new Map());
    pt.appMainCandidates.mockReturnValue([MAIN_PID]);
    identityValue = { pid: MAIN_PID, type: 'browser', marker: true };

    await inj.injectDesktopLoader(ctx());
    expect(logged(logSpy, `loader already present in the app main process (pid ${MAIN_PID})`)).toBe(true);
  });

  it('recognises an already-present loader via the inject result', async () => {
    const { pt, inj } = await freshInjector();
    pt.buildProcessMap.mockResolvedValue(new Map());
    pt.appMainCandidates.mockReturnValue([MAIN_PID]);
    injectValue = { ok: true, already: true };

    await inj.injectDesktopLoader(ctx());
    expect(logged(logSpy, `loader already present in the app main process (pid ${MAIN_PID})`)).toBe(true);
  });

  it('skips non-main processes (shared/helper) and reports the overall failure', async () => {
    const { pt, inj } = await freshInjector();
    pt.buildProcessMap.mockResolvedValue(new Map());
    pt.appMainCandidates.mockReturnValue([MAIN_PID]);
    identityValue = { pid: MAIN_PID, type: 'node', marker: false };

    await inj.injectDesktopLoader(ctx());
    expect(logged(logSpy, `pid ${MAIN_PID} is a "node" process, not the main process — skipped`)).toBe(true);
    expect(logged(warnSpy, 'injection failed for all candidate processes')).toBe(true);
  });

  it('reports a failed loader import when the evaluate throws in the target', async () => {
    const { pt, inj } = await freshInjector();
    pt.buildProcessMap.mockResolvedValue(new Map());
    pt.appMainCandidates.mockReturnValue([MAIN_PID]);
    wsMode = 'inject-exception';

    await inj.injectDesktopLoader(ctx());
    expect(logged(warnSpy, `loader import into pid ${MAIN_PID} failed: Error: boom desc`)).toBe(true);
  });

  it('survives an unexpected failure (fail-soft contract)', async () => {
    const { inj } = await freshInjector();
    await inj.injectDesktopLoader(undefined as any);   // path.join(undefined) throws inside
    expect(logged(warnSpy, 'Desktop: injection failed')).toBe(true);
  });

  it('ignores inspector responses with a wrong message id', async () => {
    const { pt, inj } = await freshInjector();
    pt.buildProcessMap.mockResolvedValue(new Map());
    pt.appMainCandidates.mockReturnValue([MAIN_PID]);
    wsMode = 'wrong-id';

    await inj.injectDesktopLoader(ctx());
    expect(logged(logSpy, `loader injected into the app main process (pid ${MAIN_PID})`)).toBe(true);
  });
});

// ─── failure modes that wait on the inspector (fake timers) ──────────────────

describe('injectDesktopLoader inspector failures', () => {
  /** Drives the activation wait (4s) and evaluate timeouts on fake timers. */
  async function drain(p: Promise<void>): Promise<void> {
    await vi.advanceTimersByTimeAsync(20_000);
    await p;
  }

  it('fails when the inspector never opens', async () => {
    vi.useFakeTimers();
    const { pt, inj } = await freshInjector();
    pt.buildProcessMap.mockResolvedValue(new Map());
    pt.appMainCandidates.mockReturnValue([MAIN_PID]);
    inspectorTargets = [];                      // nothing is listening

    await drain(inj.injectDesktopLoader(ctx()));
    expect(logged(warnSpy, `inspector did not open on pid ${MAIN_PID}`)).toBe(true);
    expect(debugProcessMock).toHaveBeenCalledWith(MAIN_PID);   // activation was attempted
  });

  it('fails when the evaluate times out (a silent inspector)', async () => {
    vi.useFakeTimers();
    const { pt, inj } = await freshInjector();
    pt.buildProcessMap.mockResolvedValue(new Map());
    pt.appMainCandidates.mockReturnValue([MAIN_PID]);
    wsMode = 'silent';

    await drain(inj.injectDesktopLoader(ctx()));
    expect(logged(warnSpy, `inspector did not open on pid ${MAIN_PID}`)).toBe(true);
  });

  for (const mode of ['error', 'close', 'malformed'] as const) {
    it(`fails when the inspector WebSocket ${mode === 'error' ? 'errors' : mode === 'close' ? 'closes' : 'sends malformed data'}`, async () => {
      vi.useFakeTimers();
      const { pt, inj } = await freshInjector();
      pt.buildProcessMap.mockResolvedValue(new Map());
      pt.appMainCandidates.mockReturnValue([MAIN_PID]);
      wsMode = mode;

      await drain(inj.injectDesktopLoader(ctx()));
      expect(logged(warnSpy, `inspector did not open on pid ${MAIN_PID}`)).toBe(true);
    });
  }

  it('fails without a WebSocket global in the extension host', async () => {
    vi.useFakeTimers();
    vi.unstubAllGlobals();                      // remove fetch AND WebSocket…
    vi.stubGlobal('fetch', fetchMock);          // …keep fetch for the port probe
    const { pt, inj } = await freshInjector();
    pt.buildProcessMap.mockResolvedValue(new Map());
    pt.appMainCandidates.mockReturnValue([MAIN_PID]);

    await drain(inj.injectDesktopLoader(ctx()));
    expect(logged(warnSpy, `inspector did not open on pid ${MAIN_PID}`)).toBe(true);
  });

  it('keeps probing when _debugProcess throws (the signal may still have been delivered)', async () => {
    vi.useFakeTimers();
    debugProcessMock.mockImplementation(() => { throw new Error('The parameter is incorrect'); });
    const { pt, inj } = await freshInjector();
    pt.buildProcessMap.mockResolvedValue(new Map());
    pt.appMainCandidates.mockReturnValue([MAIN_PID]);
    inspectorTargets = [];

    await drain(inj.injectDesktopLoader(ctx()));
    expect(logged(logSpy, `_debugProcess(${MAIN_PID}) threw`)).toBe(true);
  });

  it('falls back to SIGUSR1 on POSIX when _debugProcess is unavailable', async () => {
    vi.useFakeTimers();
    delete (process as unknown as Record<string, unknown>)._debugProcess;
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    vi.spyOn(process, 'kill').mockImplementation(killMock);
    const { pt, inj } = await freshInjector();
    pt.buildProcessMap.mockResolvedValue(new Map());
    pt.appMainCandidates.mockReturnValue([MAIN_PID]);
    inspectorTargets = [];

    await drain(inj.injectDesktopLoader(ctx()));
    expect(killMock).toHaveBeenCalledWith(MAIN_PID, 'SIGUSR1');
  });

  it('warns when SIGUSR1 cannot be delivered', async () => {
    vi.useFakeTimers();
    delete (process as unknown as Record<string, unknown>)._debugProcess;
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    vi.spyOn(process, 'kill').mockImplementation(() => { throw new Error('EPERM'); });
    const { pt, inj } = await freshInjector();
    pt.buildProcessMap.mockResolvedValue(new Map());
    pt.appMainCandidates.mockReturnValue([MAIN_PID]);
    inspectorTargets = [];

    await drain(inj.injectDesktopLoader(ctx()));
    expect(logged(warnSpy, `SIGUSR1 to ${MAIN_PID} failed`)).toBe(true);
  });
});
