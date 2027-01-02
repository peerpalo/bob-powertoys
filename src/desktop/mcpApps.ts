/**
 * MCP Apps host for Bob Desktop — the desktop twin of src/mcp/apps.ts.
 *
 * The desktop harness runs INSIDE the Electron main process
 * (bob-desktop/main/runtime.mjs) and bundles the SAME MCP layer as the IDE
 * extension: an McpHub with per-root registries (`workspaceRegistries`,
 * `startupComplete` → `client` assignment) whose sessions speak raw MCP
 * (`callTool`, `readResource`, `listResources`, `listTools` — definitions
 * with `_meta` intact). That is what makes the sharing work:
 *
 *   - the SAME early client hook (src/mcp/clientHook.ts, no environment
 *     imports) hands us every MCPClient the desktop creates,
 *   - the SAME shared core (src/mcp/appShared.ts: panel document, sandbox/
 *     CSP policies, metadata helpers; src/mcp/appRelay.ts: relay state
 *     machine and dispatch) runs the protocol,
 *   - the SAME bridge bundle (out/mcp/appBridge.js) runs in the panel — it
 *     just picks the preload transport instead of acquireVsCodeApi().
 *
 * Session API note: the objects createSession() returns are thin forwarders
 * to Bob's connector, whose methods are POSITIONAL — callTool(name, args),
 * readResource(uri), listTools() → tool ARRAY, listAllResources() →
 * {resources}, listResourceTemplates() → {resourceTemplates}. They are NOT
 * the raw SDK client's params-object API (callTool({name, arguments}), …).
 * The IDE's rawResults.ts wraps callTool positionally for the same reason.
 *
 * What is genuinely desktop-specific (this module): panels are Electron
 * surfaces fed by a private bobpt:// protocol — either a standalone
 * BrowserWindow (fallback) or, when the chat window is up, a WebContentsView
 * positioned INLINE in the conversation: a tiny controller injected into
 * the chat renderer (src/desktop/chatAnchor.ts, via executeJavaScript — the
 * page CSP blocks foreign iframes, and a WebContentsView sidesteps CSP
 * entirely) anchors a placeholder div under the tool entry ("Ran Play Sheet
 * Music (sheet-music)") and reports its rect; the view is bound to that
 * rect — the same trick VS Code webviews use. Tool calls, resource reads
 * and listings are proxied DIRECTLY on the captured MCP session (no
 * flattening, so `structuredContent`/`_meta` reach the View unharmed — and
 * the resource's `_meta.ui.csp` declaration can be honoured, which the IDE
 * host cannot do yet); ui/message is not wired (no chat manager handle).
 *
 * Detection differs from the IDE too: instead of source.onToolWillExecute/
 * onToolDidExecute (the desktop's source registry is closure-scoped), we wrap
 * `session.callTool` — before the call resolves we fetch the tool definition
 * (cached listTools) and, when it declares a ui:// resource, open the panel;
 * the raw result is then delivered through the shared relay (buffered until
 * the View completes the initialize handshake). Approval is not a concern
 * here: the desktop's permission engine asks BEFORE the session is called,
 * so a call we see was already approved.
 *
 * Gated on `bob-powertoys.mcpApps.enabled` at injection time (the SAME
 * setting as the IDE host) — the client hook must be in place before the
 * desktop boots MCP, so enabling the setting later needs a window reload.
 * Timing constraint inherited from the injection: a desktop booted before the
 * loader lands (desktop-first startup) stays stock for this feature.
 */

import { app, BrowserWindow, dialog, ipcMain, nativeTheme, protocol, shell, WebContentsView, webContents } from 'electron';
import type { BrowserWindowWebContents, HostWindow } from 'electron';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getConfiguration } from './settings.js';
import { logger } from '../logger.js';
import { onMcpClient, installMcpClientHook } from '../mcp/clientHook.js';
import { McpAppRelay, type McpAppRecord, type McpAppRelayTarget } from '../mcp/appRelay.js';
import {
  VIEW_IFRAME_CSP, VIEW_IFRAME_SANDBOX, appKey, buildAppPanelDocument, callableByApp,
  cspFromResourceMeta, normalizeArgs, rawToParams, safeJson, toolUiResourceUri,
  type BridgeConfig,
} from '../mcp/appShared.js';

/** Private scheme serving the panel documents and the shared bridge bundle. */
const PROTOCOL_SCHEME = 'bobpt';
const BRIDGE_URL = `${PROTOCOL_SCHEME}://static/appBridge.js`;
/** ipc channel between the panel preload and this host. */
const IPC_CHANNEL = '__bobPtAppBridge';
/** Piggybacked type on the desktop `app:message` ipc channel (both the runtime and the React chat ignore unknown types). */
const CHAT_MSG_TYPE = '__bobPtChatApp';
/** Default height of an inline app in the chat. */
const INLINE_APP_HEIGHT = 380;

// This bundle is <extension>/out/desktop.js — the SAME file serves as the
// panel preload (webPreferences.preload) and as the anchor-controller
// source (executeJavaScript); see src/desktop/desktop.ts. The shared bridge
// bundle is a sibling at out/mcp/appBridge.js.
const BRIDGE_PATH = join(__dirname, 'mcp', 'appBridge.js');
const PRELOAD_PATH = __filename;
const ANCHOR_SCRIPT_PATH = __filename;

// ─── Session capture (shared clientHook → our listener) ───────────────────────

/** serverName → live session (latest wins — mirrors the IDE's per-server keying). */
const sessions = new Map<string, any>();
const wrappedSessions = new WeakSet<object>();
const wrappedClients = new WeakSet<object>();
/** listTools() cache per session (definitions carry the ui:// metadata). */
const toolDefsCache = new WeakMap<object, Promise<any[]>>();
/** True while a View-initiated tools/call is in flight (re-entrancy guard). */
let relayCalling = false;

function captureClient(client: any): void {
  if (typeof client?.createSession !== 'function' || wrappedClients.has(client)) { return; }
  wrappedClients.add(client);
  const create = client.createSession.bind(client);
  client.createSession = async (name: string, ...rest: unknown[]) => {
    const session = await create(name, ...rest);
    captureSession(name, session);
    return session;
  };
}

function captureSession(server: string, session: any): void {
  if (typeof session?.callTool !== 'function' || wrappedSessions.has(session)) { return; }
  wrappedSessions.add(session);
  sessions.set(server, session);
  logger.log(`MCP Apps: captured MCP session for server "${server}" (${sessions.size} total)`);
  const call = session.callTool.bind(session);
  session.callTool = async (tool: string, args: unknown, ...rest: unknown[]) => {
    const result = await call(tool, args, ...rest);
    // Harness-initiated call (not one of our relay's): detect UI-decorated tools.
    // Best-effort — a harness call interleaving with a relay call is missed,
    // which only delays the panel until the next call of that tool.
    if (!relayCalling) { void maybeOpenApp(server, session, tool, args, result); }
    return result;
  };
}

function listToolDefs(session: any): Promise<any[]> {
  let defs = toolDefsCache.get(session);
  if (!defs) {
    defs = Promise.resolve().then(() => session.listTools?.()).then((r: any) => {
      if (Array.isArray(r?.tools)) { return r.tools; }
      return Array.isArray(r) ? r : [];
    }).catch(() => []);
    toolDefsCache.set(session, defs);
  }
  return defs;
}

// ─── Shared relay: desktop adapter ────────────────────────────────────────────

function postToBridge(app: McpAppRecord, message: unknown): void {
  try {
    const handle = app.handle as PanelHandle | undefined;
    if (handle?.webContents && !handle.webContents.isDestroyed()) {
      handle.webContents.send(IPC_CHANNEL, message);
    }
  } catch { /* panel gone */ }
}

/**
 * Host-side handle for a panel — the part the relay talks to. Both panel
 * kinds (BrowserWindow and inline WebContentsView) provide a webContents
 * (preload channel) and a dispose().
 */
interface PanelHandle {
  webContents: { send(channel: string, message: unknown): void; isDestroyed(): boolean };
  dispose(): void;
}

const desktopTarget: McpAppRelayTarget = {
  async callTool(app, toolName, args) {
    const session = sessions.get(app.serverName);
    if (!session) {
      return { isError: true, content: [{ type: 'text', text: `Server "${app.serverName}" is not available.` }] };
    }
    const def = (await listToolDefs(session)).find((d: any) => d?.name === toolName);
    if (!def) {
      return { isError: true, content: [{ type: 'text', text: `Tool "${toolName}" not found on server "${app.serverName}".` }] };
    }
    if (!callableByApp(def)) {
      return { isError: true, content: [{ type: 'text', text: `Tool "${toolName}" is not callable by apps (visibility).` }] };
    }
    // Raw session call: structuredContent/_meta reach the View unharmed.
    // The guard keeps our own call from re-triggering panel detection.
    relayCalling = true;
    try {
      return rawToParams(await session.callTool(toolName, args));
    } catch (e) {
      return { isError: true, content: [{ type: 'text', text: String((e as any)?.message ?? e) }] };
    } finally {
      relayCalling = false;
    }
  },

  async readResource(app, uri) {
    const session = mustSession(app.serverName);
    // Session API is positional (the connector wraps params internally):
    // readResource(uri, options?) → { contents: [...] }.
    return session.readResource(uri);
  },

  async listResources(app) {
    const session = mustSession(app.serverName);
    // listAllResources(timeout?) paginates and returns { resources } — the same
    // shape Bob's own list_mcp_resource tool surfaces.
    return (await session.listAllResources?.()) ?? { resources: [] };
  },

  async listResourceTemplates(app) {
    const session = mustSession(app.serverName);
    return (await session.listResourceTemplates?.()) ?? { resourceTemplates: [] };
  },

  async openLink(app, url) {
    const answer = await dialog.showMessageBox({
      type: 'question',
      buttons: ['Open', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      message: `The MCP app "${app.toolName}" wants to open:`,
      detail: url,
    });
    if (answer.response !== 0) { throw new Error('User declined to open the link'); }
    await shell.openExternal(url);
  },

  // No chat manager handle in the desktop main process (closure-scoped in the
  // runtime) — ui/message is declined for now.
  sendToChat: () => false,

  onModelContext: undefined, // stored on the record by the shared relay; not surfaced yet

  log: (app, params) => { logger.log(`mcp apps (${app.toolName}): ${safeJson(params)}`); },
};

function mustSession(serverName: string): any {
  const session = sessions.get(serverName);
  if (!session) { throw new Error(`Server "${serverName}" is not available.`); }
  return session;
}

const relay = new McpAppRelay({ target: desktopTarget, post: postToBridge, log: logger.log });

// ─── Panel windows (bobpt:// protocol) ────────────────────────────────────────

/** webContents.id → host document served at bobpt://panel/<id>/index.html (unique per window). */
const panelDocuments = new Map<number, string>();
/** webContents.id → app record (ipc routing for the preload channel). */
const panelsByWebContents = new Map<number, McpAppRecord>();
let bridgeSource: string | undefined;
let protocolInstalled = false;

function ensureProtocol(): void {
  if (protocolInstalled) { return; }
  protocolInstalled = true;
  protocol.handle(PROTOCOL_SCHEME, (request) => {
    try {
      const url = new URL(request.url);
      if (url.host === 'static' && url.pathname === '/appBridge.js') {
        bridgeSource ??= readFileSync(BRIDGE_PATH, 'utf8');
        return new Response(bridgeSource, { headers: { 'content-type': 'text/javascript; charset=utf-8' } });
      }
      if (url.host === 'panel') {
        const id = Number(url.pathname.split('/')[1]);
        const html = panelDocuments.get(id);
        if (html) { return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } }); }
      }
      return new Response('not found', { status: 404 });
    } catch (e) {
      return new Response(String(e), { status: 500 });
    }
  });
}

/** Bridge config shared by both panel kinds (window and inline). */
function buildPanelConfig(record: McpAppRecord, appHtml: string, csp: string): BridgeConfig {
  return {
    appHtml,
    hostInfo: { name: 'bob-powertoys', version: '0.1.0' },
    capabilities: {
      serverTools: {},
      serverResources: {},
      logging: {},
      openLinks: {},
    },
    hostContext: {
      theme: nativeTheme.shouldUseDarkColors ? 'dark' : 'light',
      displayMode: 'inline',
      platform: 'desktop',
      locale: app.getLocale(),
      toolInfo: { tool: record.definition },
    },
    sandbox: VIEW_IFRAME_SANDBOX,
    csp,
    webviewCspSource: `${PROTOCOL_SCHEME}:`,
  };
}

/** Dispose the panel currently registered for `key`, if any (identity-checked in relay.forget). */
function disposeExisting(key: string): void {
  const existing = relay.get(key);
  if (existing) {
    try { (existing.handle as PanelHandle | undefined)?.dispose(); } catch { /* best effort */ }
  }
}

/**
 * Open (or replace) a standalone BrowserWindow hosting an app — the fallback
 * when no desktop chat window exists. The document is served from memory
 * over bobpt:// and loads the SAME bridge bundle as the IDE panel; the
 * bridge finds the preload transport (window.__bobPtDesktopBridge).
 */
function openAppWindow(init: Omit<McpAppRecord, 'handle' | 'viewReady' | 'modelContext'>, appHtml: string, csp: string): void {
  disposeExisting(init.key);

  const title = `MCP App: ${init.toolName}`;
  const win = new BrowserWindow({
    width: 1100,
    height: 800,
    title,
    show: false,
    webPreferences: { preload: PRELOAD_PATH },
  });
  const webContentsId = win.webContents.id;
  const record: McpAppRecord = { ...init, handle: undefined, viewReady: false, modelContext: undefined };
  record.handle = {
    webContents: win.webContents,
    dispose: () => { if (!win.isDestroyed()) { win.close(); } },
  };
  // Keyed by webContents id (not the app key): replacing an app disposes the
  // old window asynchronously, and its late `closed` cleanup must not take
  // the new window's document with it.
  panelDocuments.set(webContentsId, buildAppPanelDocument(buildPanelConfig(record, appHtml, csp), BRIDGE_URL, title));
  panelsByWebContents.set(webContentsId, record);

  win.once('ready-to-show', () => { if (!win.isDestroyed()) { win.show(); } });
  win.on('closed', () => {
    panelDocuments.delete(webContentsId);
    panelsByWebContents.delete(webContentsId);
    relay.forget(record);
  });

  relay.register(record);
  win.loadURL(`${PROTOCOL_SCHEME}://panel/${webContentsId}/index.html`).catch((e: unknown) => {
    logger.error(`MCP Apps: panel window failed to load: ${String((e as any)?.message ?? e)}`);
  });
  logger.log(`MCP Apps: opened window "${record.toolName}" from server "${record.serverName}" (${record.resourceUri}, ${appHtml.length} chars)`);
}

// ─── Inline panels in the chat (WebContentsView + anchor controller) ─────────

/** The desktop chat: a BaseWindow hosting the chat renderer in a WebContentsView child (not the window's own webContents — the runtime builds it that way). Resolved at call time. */
interface ChatTarget {
  /** The window to attach our inline views to. */
  win: HostWindow;
  /** The chat renderer's webContents (anchor controller lives here). */
  chat: BrowserWindowWebContents;
  /** The chat WebContentsView — our view's bounds are relative to the window, the anchor's rect to this view. */
  chatView: WebContentsView;
}

function findChatTarget(): ChatTarget | undefined {
  for (const wc of webContents.getAllWebContents()) {
    try {
      if (wc.isDestroyed()) { continue; }
      // split (not a /.*$/ regex) — bounded work, no backtracking on long URLs
      const url = wc.getURL().split(/[?#]/, 1)[0];
      if (!url.includes('bob-desktop') || !url.endsWith('index.html')) { continue; }
      const win = wc.getOwnerBrowserWindow();
      if (!win || win.isDestroyed() || !win.contentView) { continue; }
      const chatView = (win.contentView.children ?? []).find((v) => v.webContents === wc);
      if (!chatView) { continue; }
      return { win, chat: wc, chatView };
    } catch {
      // not a desktop chat webContents
    }
  }
  return undefined;
}

let anchorSource: string | undefined;
const anchorInjected = new WeakSet<object>();

/** Inject the chat anchor controller (this same bundle's browser role) once per chat webContents. */
async function ensureAnchorController(webContents: any): Promise<boolean> {
  if (anchorInjected.has(webContents)) { return true; }
  try {
    anchorSource ??= readFileSync(ANCHOR_SCRIPT_PATH, 'utf8');
    await webContents.executeJavaScript(anchorSource);
    anchorInjected.add(webContents);
    return true;
  } catch (e) {
    logger.warn(`MCP Apps: chat anchor injection failed: ${String((e as any)?.message ?? e)}`);
    return false;
  }
}

function sendToChat(chat: BrowserWindowWebContents | undefined, payload: Record<string, unknown>): void {
  try {
    if (chat && !chat.isDestroyed()) {
      chat.send('app:message', { type: CHAT_MSG_TYPE, ...payload });
    }
  } catch { /* chat gone */ }
}

/** inlineId (= view webContents id) → the positioned view. */
const inlineViews = new Map<string, { view: WebContentsView; target: ChatTarget }>();

/** Position (or hide) an inline view per a rect report from the anchor controller. */
function placeInlineView(inlineId: string, rect: { x: number; y: number; width: number; height: number } | null, senderId: number): void {
  const entry = inlineViews.get(inlineId);
  if (!entry) { return; }
  const { view, target } = entry;
  // Only the chat webContents that owns the placeholder may position the view.
  if (target.win.isDestroyed() || target.chat.isDestroyed() || target.chat.id !== senderId) { return; }
  if (!rect || rect.width <= 0 || rect.height <= 0) {
    view.setVisible(false);
    return;
  }
  // The anchor's rect is relative to the chat view's viewport; our view's
  // bounds are relative to the window's content — offset by the chat view's
  // origin within it.
  const base = target.chatView.getBounds();
  view.setBounds({ x: base.x + rect.x, y: base.y + rect.y, width: rect.width, height: rect.height });
  view.setVisible(true);
}

/**
 * Open an app INLINE in the chat, right under its tool invocation's entry:
 * a WebContentsView loading the same bobpt:// panel document as the window
 * path (same preload, same bridge bundle — no CSP involvement, which is why
 * a view and not an iframe in the chat page), positioned over a placeholder
 * the injected anchor controller keeps under the "Ran …" row.
 *
 * PER INVOCATION: every tool call gets its own app (unique record key
 * `server:tool#n`, its own view, its own placeholder under its own entry);
 * previous invocations' apps stay where they are. The window fallback
 * stays one-per-tool (it replaces). Capped: each view is a renderer
 * process, so the oldest inline app is disposed beyond MAX_INLINE_APPS.
 */
const MAX_INLINE_APPS = 5;
/** Inline records in creation order (for the cap). */
const inlineAppOrder: McpAppRecord[] = [];

async function openInlineApp(init: Omit<McpAppRecord, 'handle' | 'viewReady' | 'modelContext'>, appHtml: string, csp: string, target: ChatTarget, toolKey: string): Promise<void> {
  const title = `MCP App: ${init.toolName}`;
  const view = new WebContentsView({ webPreferences: { preload: PRELOAD_PATH } });
  target.win.contentView.addChildView(view);
  view.setVisible(false);  // until the controller reports the first rect
  const webContentsId = view.webContents.id;

  const record: McpAppRecord = { ...init, handle: undefined, viewReady: false, modelContext: undefined };
  record.handle = {
    webContents: view.webContents,
    dispose: () => {
      inlineViews.delete(String(webContentsId));
      panelDocuments.delete(webContentsId);
      panelsByWebContents.delete(webContentsId);
      const at = inlineAppOrder.indexOf(record);
      if (at >= 0) { inlineAppOrder.splice(at, 1); }
      sendToChat(target.chat, { cmd: 'remove', inlineId: String(webContentsId) });
      try { target.win.contentView.removeChildView(view); } catch { /* window gone */ }
      try { view.webContents.close(); } catch { /* best effort */ }
      relay.forget(record);
    },
  };

  panelDocuments.set(webContentsId, buildAppPanelDocument(buildPanelConfig(record, appHtml, csp), BRIDGE_URL, title));
  panelsByWebContents.set(webContentsId, record);
  inlineViews.set(String(webContentsId), { view, target });
  relay.register(record);

  // Cap: each inline view is a renderer process — dispose the oldest.
  inlineAppOrder.push(record);
  while (inlineAppOrder.length > MAX_INLINE_APPS) {
    const oldest = inlineAppOrder[0];
    logger.warn(`MCP Apps: inline app cap reached — disposing the oldest (${oldest.key})`);
    try { (oldest.handle as PanelHandle | undefined)?.dispose(); } catch { /* best effort */ }
  }

  view.webContents.loadURL(`${PROTOCOL_SCHEME}://panel/${webContentsId}/index.html`).catch((e: unknown) => {
    logger.error(`MCP Apps: inline panel failed to load: ${String((e as any)?.message ?? e)}`);
  });

  if (await ensureAnchorController(target.chat)) {
    sendToChat(target.chat, {
      cmd: 'anchor',
      spec: {
        inlineId: String(webContentsId),
        toolKey,
        toolName: init.toolName,
        serverName: init.serverName,
        height: INLINE_APP_HEIGHT,
      },
    });
  }
  logger.log(`MCP Apps: opened inline "${record.toolName}" from server "${record.serverName}" (${record.resourceUri}, ${appHtml.length} chars)`);
}

// ─── Tool-call detection → panel + result ─────────────────────────────────────

/** toolKey → number of invocations hosted this session (for per-invocation record keys). */
const invocationCounts = new Map<string, number>();

/**
 * After a harness tool call completed: when the tool declares a ui://
 * resource, read it and open the app panel — INLINE in the chat when the
 * desktop chat window is up (one app PER INVOCATION, each under its own
 * entry), else a standalone window (one per tool) — then deliver the raw
 * result through the shared relay (buffered until the View initializes).
 */
async function maybeOpenApp(server: string, session: any, tool: string, args: unknown, result: any): Promise<void> {
  try {
    const toolKey = appKey(server, tool);

    const definition = (await listToolDefs(session)).find((d: any) => d?.name === tool);
    const resourceUri = toolUiResourceUri(definition);
    if (!resourceUri) { return; }

    const resource = await session.readResource?.(resourceUri);
    const content = resource?.contents?.find((c: any) => typeof c?.text === 'string');
    if (!content || !String(content.mimeType ?? '').startsWith('text/html')) {
      logger.warn(`MCP Apps: resource ${resourceUri} on "${server}" is not an HTML app (${content?.mimeType ?? 'no content'})`);
      return;
    }

    // The session path preserves `_meta` — honour the declared CSP when present
    // (the IDE host cannot do this yet: read_mcp_resource drops it).
    const csp = cspFromResourceMeta(content._meta?.ui ?? content._meta) ?? VIEW_IFRAME_CSP;
    const invocation = invocationCounts.get(toolKey) ?? 0;
    invocationCounts.set(toolKey, invocation + 1);
    const init = {
      // Per-invocation key — every call gets its own app and result.
      key: `${toolKey}#${invocation}`,
      serverName: server,
      toolName: tool,
      resourceUri,
      definition,
      args: normalizeArgs(args),
    };

    const chatTarget = findChatTarget();
    if (chatTarget) {
      await openInlineApp(init, content.text as string, csp, chatTarget, toolKey);
    } else {
      // Window fallback stays one-per-tool (it replaces).
      openAppWindow({ ...init, key: toolKey }, content.text as string, csp);
    }

    relay.deliverResult(init.key, rawToParams(result));
  } catch (e) {
    // Error.message is non-enumerable — safeJson(e) alone would drop it.
    logger.error(`MCP Apps: failed to host app for ${server}/${tool}: ${String((e as any)?.message ?? safeJson(e))}`);
  }
}

// ─── Race watchdog (diagnostics) ───────────────────────────────────────

/**
 * The client hook only sees MCP clients created AFTER the loader lands. A
 * desktop window auto-restored at app start races extension activation and
 * can boot its MCP first — every tool call is then invisible to us, and the
 * failure is otherwise SILENT (no log line at all). This watchdog polls for
 * the chat renderer, wraps its `send` (the runtime pushes every chat update
 * through it), and makes the failure loud:
 *   - logs the chat + captured-session state once per chat webContents;
 *   - on an MCP tool call with zero captured sessions, logs the recovery
 *     hint (throttled). Recovery works because a fresh workspace registry
 *     re-fires the client hook: open a different folder in the desktop, or
 *     restart Bob with the desktop closed and reopen it from the IDE.
 */
const wrappedChatSends = new WeakSet<object>();
let lastMissingSessionWarning = 0;

function installChatWatchdog(): void {
  const timer = setInterval(() => {
    try {
      const target = findChatTarget();
      if (!target || wrappedChatSends.has(target.chat)) { return; }
      wrappedChatSends.add(target.chat);
      (sessions.size === 0 ? logger.warn : logger.log)(
        `MCP Apps: chat found (webContents ${target.chat.id}); ${sessions.size} MCP session(s) captured`
        + (sessions.size === 0
          ? ' — NONE: the desktop\'s MCP started before PowerToys loaded (auto-restored desktop?). Open a different folder in the desktop, or restart Bob with the desktop closed and reopen it from the IDE, to recover'
          : ''),
      );
      const send = target.chat.send.bind(target.chat) as (channel: string, message: any, ...rest: unknown[]) => unknown;
      (target.chat as any).send = (channel: string, message: any, ...rest: unknown[]) => {
        try {
          if (channel === 'app:message' && message?.type === 'toolCall' && sessions.size === 0) {
            const name = String(message.usage?.signature?.name ?? '');
            if (name.startsWith('mcp__') && Date.now() - lastMissingSessionWarning > 60_000) {
              lastMissingSessionWarning = Date.now();
              logger.warn(`MCP Apps: saw MCP tool call "${name}" but no session was captured — the desktop's MCP servers started before the loader was injected (see hint above)`);
            }
          }
        } catch { /* diagnostics only */ }
        return send(channel, message, ...rest);
      };
    } catch { /* best effort */ }
  }, 5_000);
  timer.unref?.();
}

// ─── Installation ─────────────────────────────────────────────────────────────

/**
 * Activate the MCP Apps host in the desktop main process. Installs the shared
 * client hook (must precede the desktop's MCP startup — reload the window
 * when the setting is enabled later) and the panel plumbing. Idempotent.
 */
export function installDesktopMcpApps(): void {
  if (!getConfiguration('bob-powertoys').get<boolean>('mcpApps.enabled', false)) {
    logger.log('MCP Apps: host disabled (bob-powertoys.mcpApps.enabled = false) — enable and reload to activate');
    return;
  }

  onMcpClient(captureClient);
  installMcpClientHook();
  ensureProtocol();
  installChatWatchdog();
  ipcMain.on(IPC_CHANNEL, (event, message) => {
    const record = panelsByWebContents.get(event.sender.id);
    if (!record || event.sender.isDestroyed?.()) { return; }
    relay.handleBridgeMessage(record, message);
  });

  // Anchor-controller traffic, piggybacked on the desktop `app:message` ipc
  // channel (the runtime and the React chat both ignore the private type):
  // rect reports position the inline WebContentsView over the placeholder.
  ipcMain.on('app:message', (event, message: any) => {
    if (!message || message.type !== CHAT_MSG_TYPE) { return; }
    if (message.cmd === 'rect') {
      placeInlineView(String(message.inlineId), message.rect ?? null, event.sender.id);
    } else if (message.cmd === 'anchored') {
      logger.log(`MCP Apps: inline app ${message.inlineId} anchored to entry #${message.ordinal} ("${String(message.label ?? '')}")`);
    }
  });

  logger.log('MCP Apps: desktop host installed (MCP sessions hooked; ui:// tool calls render inline in the chat, window fallback)');
}
