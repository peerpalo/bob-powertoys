/**
 * Ambient types for the subset of 'electron' the desktop modules use.
 * The loader (and the app panel preload) run INSIDE the app's Electron main
 * process / panel renderer (delivered there by src/desktop/injector.ts),
 * where the module exists at runtime — this declaration only satisfies
 * type-checking without adding a dependency.
 */
declare module 'electron' {
  export const app: {
    /** e.g. app.getPath('userData') → the IDE's user data directory. */
    getPath(name: string): string;
    /** The application locale (BCP 47), for the host context. */
    getLocale(): string;
  };
  export const nativeTheme: {
    /** True when the OS/UI prefers dark colors. */
    shouldUseDarkColors: boolean;
  };
  export const protocol: {
    /** Intercept requests to a custom scheme (Electron ≥ 25). */
    handle(scheme: string, handler: (request: { url: string }) => Response | Promise<Response>): void;
  };
  export const ipcMain: {
    on(channel: string, listener: (event: { sender: { id: number; isDestroyed?(): boolean } }, message: any) => void): void;
  };
  export const dialog: {
    showMessageBox(options: {
      type?: string; buttons?: string[]; defaultId?: number; cancelId?: number;
      message: string; detail?: string;
    }): Promise<{ response: number }>;
  };
  export const shell: {
    openExternal(url: string): Promise<void>;
  };
  export const contextBridge: {
    exposeInMainWorld(apiKey: string, api: unknown): void;
  };
  export const ipcRenderer: {
    send(channel: string, message: unknown): void;
    on(channel: string, listener: (event: unknown, message: any) => void): void;
  };
  /** Enumerates every webContents in the process (windows, views, webviews). */
  export const webContents: {
    getAllWebContents(): BrowserWindowWebContents[];
  };
  export interface BrowserWindowWebContents {
    readonly id: number;
    send(channel: string, message: unknown): void;
    isDestroyed(): boolean;
    /** The page URL (file://…/bob-desktop/renderer/index.html for the chat renderer). */
    getURL(): string;
    /** Runs code in the page's main world — NOT subject to the page's CSP. */
    executeJavaScript(code: string): Promise<unknown>;
    /** The window this webContents is attached to (the chat renderer lives in a WebContentsView child). */
    getOwnerBrowserWindow(): HostWindow | null;
  }

  /** A window we can attach child views to (BrowserWindow or BaseWindow). */
  export interface HostWindow {
    isDestroyed(): boolean;
    contentView: ContentView;
  }
  export interface BrowserWindowOptions {
    width?: number;
    height?: number;
    title?: string;
    show?: boolean;
    webPreferences?: { preload?: string };
  }
  export class BrowserWindow {
    static getAllWindows(): BrowserWindow[];
    webContents: BrowserWindowWebContents;
    /** The window's content area — hosts child WebContentsViews. */
    contentView: ContentView;
    constructor(options?: BrowserWindowOptions);
    loadURL(url: string): Promise<void>;
    once(event: string, listener: () => void): void;
    on(event: string, listener: () => void): void;
    show(): void;
    isDestroyed(): boolean;
    close(): void;
  }

  export interface ContentView {
    addChildView(view: WebContentsView): void;
    removeChildView(view: WebContentsView): void;
    /** Top-level child views (the desktop chat renderer is one of them). */
    readonly children: WebContentsView[];
  }

  /** A webContents with its own bounds inside a window — not subject to the host page's CSP. */
  export class WebContentsView {
    webContents: PanelWebContents;
    constructor(options?: { webPreferences?: { preload?: string } });
    setBounds(bounds: { x: number; y: number; width: number; height: number }): void;
    /** Bounds relative to the parent view/window. */
    getBounds(): { x: number; y: number; width: number; height: number };
    setVisible(visible: boolean): void;
  }

  /** webContents of a hosted panel (window or view): can load a URL and be closed. */
  export interface PanelWebContents extends BrowserWindowWebContents {
    loadURL(url: string): Promise<void>;
    close(): void;
  }
}
