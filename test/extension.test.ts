import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * extension.ts activation flow. Every register* module is mocked, so the
 * tests exercise the orchestration only: hooks and gates, the two-phase
 * Bob registration (login-deferred), the status bar lifecycle, commands,
 * and the one-time globalState migration.
 */

vi.mock('../src/tools/breakpoints.js', () => ({ registerBreakpointTools: vi.fn((source: any) => source.registerTool({ id: 'bp', enabled: () => true })) }));
vi.mock('../src/tools/debugControl.js', () => ({ registerDebugControlTools: vi.fn() }));
vi.mock('../src/tools/debugConsole.js', () => ({ registerDebugConsoleTools: vi.fn() }));
vi.mock('../src/tools/debugSession.js', () => ({ registerDebugSessionTools: vi.fn() }));
vi.mock('../src/tools/terminalConsole.js', () => ({
  registerTerminalCapture: vi.fn(),
  registerTerminalConsoleTools: vi.fn((source: any) => source.registerTool({ id: 'term', enabled: () => true })),
}));
vi.mock('../src/tools/universeAnswer.js', () => ({ registerUniverseAnswerTool: vi.fn() }));
vi.mock('../src/tools/workspace.js', () => ({ registerWorkspaceTools: vi.fn(), registerWebviewOpenFilePatch: vi.fn() }));
vi.mock('../src/tools/bobExtensions.js', () => ({ registerBobExtensionsTools: vi.fn() }));
vi.mock('../src/tools/videos.js', () => ({ registerVideoTools: vi.fn() }));
vi.mock('../src/debugAdapter.js', () => ({ registerDebugAdapterTracker: vi.fn(() => ({ dispose: () => {} })) }));
vi.mock('../src/mcp/apps.js', () => ({ registerMcpApps: vi.fn(), mcpAppsEnabled: vi.fn(() => false) }));
vi.mock('../src/mcp/share.js', () => ({ installMcpShare: vi.fn() }));
vi.mock('../src/mcp/rawResults.js', () => ({ installMcpCapture: vi.fn() }));
vi.mock('../src/desktop/injector.js', () => ({ injectDesktopLoader: vi.fn() }));
vi.mock('../src/taskManager.js', () => ({ registerTaskCommands: vi.fn(), registerTaskPersistence: vi.fn(), restoreTasks: vi.fn() }));
vi.mock('../src/utils.js', () => ({
  registerTaskManager: vi.fn(),
  forceFirstParty: vi.fn(() => true),
  isAreaEnabled: vi.fn(() => true),
  desktopEnabled: vi.fn(() => false),
}));

import { SHOW_STATUS_COMMAND, RELOAD_COMMAND } from '../src/consts.js';

function makeContext() {
  const state = new Map<string, any>();
  return {
    subscriptions: [] as any[],
    globalState: {
      get: (k: string) => state.get(k),
      update: async (k: string, v: any) => { v === undefined ? state.delete(k) : state.set(k, v); },
      keys: () => Array.from(state.keys()),
    },
    extensionUri: { fsPath: '/ext', toString: () => 'file:///ext' },
    extensionPath: '/ext',
    extension: { packageJSON: { version: '0.11.0' } },
  };
}

/** A fake Bob extension — like VS Code, activate() populates .exports. */
function makeBob(broken?: 'no-register-source' | 'no-register-tool') {
  const source: any = {
    registerTool: broken === 'no-register-tool' ? undefined : vi.fn(),
    onEntitlementChange: vi.fn(),
  };
  const exports: any = broken === 'no-register-source' ? {} : { registerSource: vi.fn(() => source) };
  const bob: any = {
    exports: undefined as any,
    activate: vi.fn(async () => { bob.exports = exports; return exports; }),
    source,
  };
  return bob;
}

async function fresh() {
  vi.resetModules();
  const extension: any = await import('../src/extension.js');
  const mocks: any = {
    breakpoints: await import('../src/tools/breakpoints.js'),
    terminalConsole: await import('../src/tools/terminalConsole.js'),
    workspaceTools: await import('../src/tools/workspace.js'),
    debugAdapter: await import('../src/debugAdapter.js'),
    mcpApps: await import('../src/mcp/apps.js'),
    share: await import('../src/mcp/share.js'),
    rawResults: await import('../src/mcp/rawResults.js'),
    injector: await import('../src/desktop/injector.js'),
    taskManager: await import('../src/taskManager.js'),
    utils: await import('../src/utils.js'),
    vscode: await import('vscode'),
  };
  return { extension, mocks };
}

const flush = () => new Promise(r => setTimeout(r, 20));
const callsOf = (spy: any) => spy.mock.calls.map((c: unknown[]) => String(c[0]));
const logged = (spy: any, text: string) => callsOf(spy).some(s => s.includes(text));

let logSpy: any, warnSpy: any, errorSpy: any;

beforeEach(() => {
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('activate', () => {
  it('shows a status-bar error when Bob is not installed', async () => {
    const { extension, mocks } = await fresh();
    mocks.vscode.extensions.__installed = {};      // no IBM.bob-code

    extension.activate(makeContext());
    await flush();

    expect(logged(errorSpy, 'Bob extension not found')).toBe(true);
    const status = mocks.vscode.__records.statusItems[0];
    expect(status.text).toContain('$(error)');
    expect(status.command).toBe(RELOAD_COMMAND);
  });

  it('installs the early hooks and honours the mcpApps/desktop gates', async () => {
    const { extension, mocks } = await fresh();
    mocks.vscode.extensions.__installed = {};
    (mocks.mcpApps.mcpAppsEnabled as any).mockReturnValue(true);
    (mocks.utils.desktopEnabled as any).mockReturnValue(true);

    extension.activate(makeContext());
    await flush();

    expect(mocks.share.installMcpShare).toHaveBeenCalledTimes(1);
    expect(mocks.rawResults.installMcpCapture).toHaveBeenCalledTimes(1);
    expect(mocks.injector.injectDesktopLoader).toHaveBeenCalledTimes(1);

    (mocks.mcpApps.mcpAppsEnabled as any).mockReturnValue(false);
    (mocks.utils.desktopEnabled as any).mockReturnValue(false);
    extension.activate(makeContext());
    await flush();
    expect(mocks.rawResults.installMcpCapture).toHaveBeenCalledTimes(1);   // still once — gate closed
    expect(mocks.injector.injectDesktopLoader).toHaveBeenCalledTimes(1);
  });

  it('wipes stale globalState once, then never again', async () => {
    const { extension, mocks } = await fresh();
    mocks.vscode.extensions.__installed = {};
    const context = makeContext();
    context.globalState.update('bob-powertoys.stale-key', 'x');

    extension.activate(context);
    await flush();
    expect(await context.globalState.get('bob-powertoys.stale-key')).toBeUndefined();
    expect(await context.globalState.get('bob-powertoys.migration.083.done')).toBe(true);
    const logCalls = callsOf(logSpy).filter(s => s.includes('wiping 1 key(s)')).length;
    expect(logCalls).toBe(1);

    // second activation with the same context: the flag prevents a re-wipe
    context.globalState.update('bob-powertoys.fresh-key', 'y');
    extension.activate(context);
    await flush();
    expect(await context.globalState.get('bob-powertoys.fresh-key')).toBe('y');
  });

  it('registers every tool group and completes the login-dependent setup', async () => {
    const { extension, mocks } = await fresh();
    const bob = makeBob();
    mocks.vscode.extensions.__installed = { 'IBM.bob-code': bob };

    extension.activate(makeContext());
    await flush();

    expect(logged(logSpy, 'Successfully registered 2 tools with Bob')).toBe(true);   // bp + term from the mocks
    expect(mocks.breakpoints.registerBreakpointTools).toHaveBeenCalled();
    expect(mocks.terminalConsole.registerTerminalConsoleTools).toHaveBeenCalled();
    expect(mocks.mcpApps.registerMcpApps).toHaveBeenCalled();
    expect(logged(logSpy, 'forceFirstParty: applied')).toBe(true);

    // phase 2 (registerTaskManager resolves)
    expect(mocks.taskManager.registerTaskPersistence).toHaveBeenCalled();
    expect(mocks.taskManager.restoreTasks).toHaveBeenCalled();
    expect(mocks.workspaceTools.registerWebviewOpenFilePatch).toHaveBeenCalled();
    expect(mocks.debugAdapter.registerDebugAdapterTracker).toHaveBeenCalled();
    const status = mocks.vscode.__records.statusItems.at(-1);
    expect(status.text).toContain('$(debug-alt)');
  });

  it('defers the login-dependent setup until the entitlement changes', async () => {
    const { extension, mocks } = await fresh();
    const bob = makeBob();
    mocks.vscode.extensions.__installed = { 'IBM.bob-code': bob };
    (mocks.utils.registerTaskManager as any).mockRejectedValueOnce(new Error('not logged in'));

    extension.activate(makeContext());
    await flush();

    expect(logged(warnSpy, 'will retry on entitlement change')).toBe(true);
    expect(mocks.taskManager.registerTaskPersistence).not.toHaveBeenCalled();
    expect(mocks.vscode.__records.statusItems.at(-1).text).toContain('$(error)');

    // Bob logs in → the entitlement listener retries once and completes
    (mocks.utils.registerTaskManager as any).mockResolvedValue(undefined);
    const onEntitlementChange = bob.source.onEntitlementChange.mock.calls[0][0];
    onEntitlementChange();
    await flush();
    expect(mocks.taskManager.registerTaskPersistence).toHaveBeenCalledTimes(1);
  });

  it('reports broken Bob APIs on the status bar', async () => {
    const noRegisterSource = await fresh();
    noRegisterSource.mocks.vscode.extensions.__installed = { 'IBM.bob-code': makeBob('no-register-source') };
    noRegisterSource.extension.activate(makeContext());
    await flush();
    expect(logged(errorSpy, 'Bob registerSource API not found')).toBe(true);

    const noRegisterTool = await fresh();
    noRegisterTool.mocks.vscode.extensions.__installed = { 'IBM.bob-code': makeBob('no-register-tool') };
    noRegisterTool.extension.activate(makeContext());
    await flush();
    expect(logged(errorSpy, 'Source registerTool method not found')).toBe(true);
  });
});

describe('commands', () => {
  it('showStatus reports tool counts, sessions and disabled areas', async () => {
    const { extension, mocks } = await fresh();
    mocks.vscode.extensions.__installed = { 'IBM.bob-code': makeBob() };
    extension.activate(makeContext());
    await flush();   // registration must complete so registeredTools is populated

    const showStatus = mocks.vscode.__records.commands.find(c => c.id === SHOW_STATUS_COMMAND)!.cb;
    showStatus();
    const message = mocks.vscode.__records.infoMessages.at(-1);
    expect(message.message).toContain('Tools Active: 2');
    expect(message.message).toContain('Active Debug Session: None');
    expect(message.message).toContain('Disabled areas: none');
  });

  it('reload re-registers when Bob is present, reports an error otherwise', async () => {
    const { extension, mocks } = await fresh();
    const bob = makeBob();
    mocks.vscode.extensions.__installed = { 'IBM.bob-code': bob };
    extension.activate(makeContext());
    await flush();
    const activations = bob.activate.mock.calls.length;

    const reload = mocks.vscode.__records.commands.find(c => c.id === RELOAD_COMMAND)!.cb;
    reload();
    await flush();
    expect(bob.activate.mock.calls.length).toBe(activations + 1);
    expect(mocks.vscode.__records.statusItems.at(-1).text).toContain('$(debug-alt)');

    mocks.vscode.extensions.__installed = {};     // Bob vanished
    reload();
    await flush();
    expect(mocks.vscode.__records.errorMessages.at(-1).message).toContain('Bob extension not found — cannot reload');
  });

  it('logs tool area enable/disable changes', async () => {
    const { extension, mocks } = await fresh();
    mocks.vscode.extensions.__installed = {};
    extension.activate(makeContext());
    await flush();

    const listener = mocks.vscode.workspace.__configListener;
    listener({ affectsConfiguration: (key: string) => key === 'tools.enableDebug' });
    expect(logged(logSpy, 'Debug tools enabled')).toBe(true);
  });
});

describe('deactivate', () => {
  it('disposes the status bar item', async () => {
    const { extension, mocks } = await fresh();
    mocks.vscode.extensions.__installed = {};
    extension.activate(makeContext());
    await flush();
    const status = mocks.vscode.__records.statusItems[0];
    let disposed = false;
    status.dispose = () => { disposed = true; };

    extension.deactivate();
    expect(disposed).toBe(true);
    expect(logged(logSpy, 'Extension deactivated')).toBe(true);
  });
});
