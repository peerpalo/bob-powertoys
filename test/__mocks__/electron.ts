/**
 * Functional 'electron' mock for tests.
 *
 *  - app.getPath points at a nonexistent directory by default (settings read
 *    safely returns undefined); tests override it via the global
 *    __bobPtTestUserData (survives vi.resetModules, which re-instantiates
 *    this module). dialog.showMessageBox answers via __bobPtTestDialogResponse.
 *  - contextBridge / ipcRenderer record their interactions in __records
 *    (appPanelPreload tests).
 *  - BrowserWindow / WebContentsView / webContents / ipcMain / protocol /
 *    dialog / shell / nativeTheme are functional enough to drive the desktop
 *    MCP Apps host (src/desktop/mcpApps.ts): windows own webContents with
 *    recording send()/loadURL()/executeJavaScript(), ipc handlers and the
 *    protocol handler are captured for direct invocation, and
 *    webContents.getAllWebContents() returns everything created so far.
 */

/** Recorded interactions for assertions — reset from tests when needed. */
export const __records = {
  exposed: [] as Array<{ apiKey: string; api: any }>,
  ipcSent: [] as Array<{ channel: string; message: unknown }>,
  ipcListeners: new Map<string, Array<(message: any) => void>>(),
  ipcMainHandlers: new Map<string, Array<(event: any, message: any) => void>>(),
  protocolHandlers: new Map<string, (request: { url: string }) => any>(),
  allWebContents: [] as any[],
  dialogCalls: [] as any[],
  openedExternal: [] as string[],
};

let nextWebContentsId = 1;

/** A fake webContents — used by the classes below and directly by tests. */
export function __makeWebContents(extra: Record<string, unknown> = {}): any {
  const wc: any = {
    id: nextWebContentsId++,
    __sent: [] as Array<{ channel: string; message: unknown }>,
    __destroyed: false,
    send(channel: string, message: unknown) { wc.__sent.push({ channel, message }); },
    isDestroyed: () => wc.__destroyed,
    loadURL: (url: string) => { wc.__loadedUrl = url; return Promise.resolve(); },
    executeJavaScript: async (source: string) => { wc.__executedSources = [...(wc.__executedSources ?? []), source]; return undefined; },
    close: () => { wc.__destroyed = true; },
    getURL: () => wc.__url ?? '',
    getBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
    setBounds: (b: any) => { wc.__bounds = b; },
    setVisible: (v: boolean) => { wc.__visible = v; },
    getOwnerBrowserWindow: () => undefined,
    ...extra,
  };
  return wc;
}

export const app = {
  getPath(_name: string): string {
    return (globalThis as any).__bobPtTestUserData ?? '/nonexistent/bob-powertoys-test-user-data';
  },
  getLocale(): string { return 'en-US'; },
};

export const contextBridge = {
  exposeInMainWorld(apiKey: string, api: any): void {
    __records.exposed.push({ apiKey, api });
  },
};

export const ipcRenderer = {
  send(channel: string, message: unknown): void {
    __records.ipcSent.push({ channel, message });
  },
  on(channel: string, listener: (_event: unknown, message: any) => void): void {
    const list = __records.ipcListeners.get(channel) ?? [];
    list.push((message: any) => listener(undefined, message));
    __records.ipcListeners.set(channel, list);
  },
};

export class BrowserWindow {
  static __all: BrowserWindow[] = [];
  webContents: any;
  contentView: { children: any[] };
  __destroyed = false;
  __shown = false;
  __loadedUrl?: string;
  __listeners = new Map<string, Array<() => void>>();

  constructor(public options: any) {
    const win = this;
    this.webContents = __makeWebContents({ getOwnerBrowserWindow: () => win });
    this.contentView = {
      children: [] as any[],
      addChildView: (v: any) => { win.contentView.children.push(v); },
      removeChildView: (v: any) => { win.contentView.children = win.contentView.children.filter(c => c !== v); },
    };
    __records.allWebContents.push(this.webContents);
    BrowserWindow.__all.push(this);
  }
  isDestroyed(): boolean { return this.__destroyed; }
  show(): void { this.__shown = true; }
  once(event: string, cb: () => void): void { this.on(event, cb); }
  on(event: string, cb: () => void): void {
    const list = this.__listeners.get(event) ?? [];
    list.push(cb);
    this.__listeners.set(event, list);
  }
  close(): void {
    if (this.__destroyed) { return; }
    this.__destroyed = true;
    this.webContents.__destroyed = true;
    (this.__listeners.get('closed') ?? []).forEach(cb => cb());
  }
  loadURL(url: string): Promise<void> { this.__loadedUrl = url; return Promise.resolve(); }
}

export class WebContentsView {
  webContents: any;
  __bounds: any;
  __visible = true;
  constructor(_options?: any) {
    this.webContents = __makeWebContents();
    __records.allWebContents.push(this.webContents);
  }
  setBounds(b: any): void { this.__bounds = b; }
  setVisible(v: boolean): void { this.__visible = v; }
}

export const webContents = {
  getAllWebContents: () => __records.allWebContents,
};

export const dialog = {
  showMessageBox: async (opts: any): Promise<{ response: number }> => {
    __records.dialogCalls.push(opts);
    return { response: (globalThis as any).__bobPtTestDialogResponse ?? 1 };
  },
};

export const ipcMain = {
  on(channel: string, handler: (event: any, message: any) => void): void {
    const list = __records.ipcMainHandlers.get(channel) ?? [];
    list.push(handler);
    __records.ipcMainHandlers.set(channel, list);
  },
};

export const nativeTheme = { shouldUseDarkColors: true };

export const protocol = {
  registerSchemesAsPrivileged: () => {},
  handle: (scheme: string, handler: (request: { url: string }) => any): void => {
    __records.protocolHandlers.set(scheme, handler);
  },
};

export const shell = {
  openExternal: async (url: string): Promise<void> => { __records.openedExternal.push(url); },
};
