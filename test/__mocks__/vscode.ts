// Minimal vscode mock — covers utils.ts, workspace.ts, bobExtensions.ts, terminalConsole.ts,
// apps.ts (webview panels, messages) and extension.ts (activation flow).
// Tests that exercise vscode-dependent code paths should mock more specifically
// (e.g. override extensions.__installed in a beforeEach).

/** Recorded interactions for assertions — reset from tests when needed. */
export const __records = {
  commands: [] as Array<{ id: string; cb: (...args: any[]) => any }>,
  infoMessages: [] as any[],
  errorMessages: [] as any[],
  panels: [] as any[],
  statusItems: [] as any[],
  openExternal: [] as string[],
};

export const env = {
  appRoot: '',
  language: 'en',
  openExternal: async (uri: any): Promise<boolean> => {
    __records.openExternal.push(String(uri?.toString?.() ?? uri));
    return true;
  },
};

// Mutable config store — tests can write to mockConfig to control getConfiguration behaviour.
export const mockConfig: Record<string, any> = {};
export const workspace = {
  workspaceFolders: [] as any[],
  getConfiguration: (section?: string) => ({
    get: <T>(key: string, defaultValue: T): T => {
      const full = section ? `${section}.${key}` : key;
      return full in mockConfig ? mockConfig[full] : defaultValue;
    },
  }),
  onDidChangeConfiguration: (handler: any) => { (workspace as any).__configListener = handler; return { dispose: () => {} }; },
};
export const Uri = {
  joinPath: (..._args: any[]) => ({ fsPath: '' }),
  parse: (s: string) => ({ toString: () => s, fsPath: s }),
};
export const ViewColumn = { Active: 1, Beside: 2 };
export const ColorThemeKind = { Light: 1, Dark: 2, HighContrast: 3 };
export const StatusBarAlignment = { Left: 1, Right: 2 };
export const debug = {
  activeDebugSession: undefined as any,
  breakpoints: [] as any[],
};
export const commands = {
  registerCommand: (id: string, cb: (...args: any[]) => any) => {
    __records.commands.push({ id, cb });
    return { dispose: () => {} };
  },
};
export const extensions = {
  all: [] as any[],
  /** Tests install fake extensions here: extensions.__installed['IBM.bob-code'] = fake. */
  __installed: {} as Record<string, any>,
  getExtension: (id: string) => (extensions as any).__installed?.[id],
};
export const window = {
  terminals: [] as any[],
  activeTerminal: null as any,
  onDidStartTerminalShellExecution: (_handler: any) => ({ dispose: () => {} }),
  onDidCloseTerminal: (_handler: any) => ({ dispose: () => {} }),
  activeColorTheme: { kind: ColorThemeKind.Dark },
  createStatusBarItem: () => {
    const item: any = { text: '', command: undefined, tooltip: undefined, show() {}, hide() {}, dispose() {} };
    __records.statusItems.push(item);
    return item;
  },
  createWebviewPanel: (viewType: any, title: any, showOptions: any, options: any) => {
    const panel: any = {
      viewType, title, showOptions, options,
      __posted: [] as any[],
      __msgListeners: [] as any[],
      __disposeListeners: [] as any[],
      __disposed: false,
      webview: {
        cspSource: 'https://test-csp-source',
        html: '',
        asWebviewUri: (uri: any) => ({ toString: () => `vscode-webview://test${uri?.fsPath ?? ''}` }),
        onDidReceiveMessage: (cb: any) => { panel.__msgListeners.push(cb); return { dispose: () => {} }; },
        postMessage: async (m: any) => { panel.__posted.push(m); return true; },
      },
      onDidDispose: (cb: any) => { panel.__disposeListeners.push(cb); return { dispose: () => {} }; },
      dispose: () => { panel.__disposed = true; panel.__disposeListeners.forEach((cb: any) => cb()); },
    };
    __records.panels.push(panel);
    return panel;
  },
  showInformationMessage: (message: any, options?: any, ...items: any[]) => {
    __records.infoMessages.push({ message, options, items });
    return Promise.resolve((globalThis as any).__bobPtTestMessageAnswer);
  },
  showErrorMessage: (message: any, ...items: any[]) => {
    __records.errorMessages.push({ message, items });
    return Promise.resolve(undefined);
  },
};
