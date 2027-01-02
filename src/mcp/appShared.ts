/**
 * Shared core of the MCP Apps host — everything environment-neutral.
 *
 * Two hosts run the same MCP Apps experience:
 *   - the IDE extension host (src/mcp/apps.ts — panels are VS Code webviews,
 *     tool calls proxied through Bob's live tool instances), and
 *   - the Bob Desktop main process (src/desktop/mcpApps.ts — panels are
 *     Electron BrowserWindows, tool calls proxied through the MCP session
 *     captured by the shared clientHook).
 *
 * This module holds the parts both need and nothing else: the wire types of
 * the bridge relay, the pure helpers over MCP tool/resource metadata, the
 * View iframe sandbox/CSP policies (incl. the spec's structured `_meta.ui.csp`
 * declaration), and the host document builder that bootstraps the bundled
 * official AppBridge (out/mcp/appBridge.js — ONE bundle for both hosts; the
 * bridge picks its transport at runtime, see src/mcp/appBridge.ts).
 *
 * Must stay importable from BOTH the extension host (vscode allowed) and the
 * desktop loader (electron external, vscode FORBIDDEN) — no environment
 * imports here.
 */

/** Wire shape of the relay messages between the bridge bundle and a host. */
export interface RelayMessage {
  __bobPtBridge: true;
  kind: 'request' | 'response' | 'command' | 'notify';
  id?: number;
  method?: string;
  params?: unknown;
  cmd?: string;
  result?: unknown;
  error?: string;
}

/** `tool-result` params as sent to the View (raw MCP result shape). */
export interface ToolResultParams {
  content: unknown[];
  structuredContent?: unknown;
  _meta?: unknown;
  isError?: boolean;
}

/** Sandbox attribute for the View iframe (desktop-host path, null origin). */
export const VIEW_IFRAME_SANDBOX = 'allow-scripts allow-forms allow-popups allow-modals';

/**
 * Permissive fallback CSP for the View iframe, used when the resource
 * declares no `_meta.ui.csp` (or the host cannot read `_meta` — the IDE's
 * read_mcp_resource drops it; the desktop reads the session directly and
 * can honour the declaration, see cspFromResourceMeta).
 *
 * Network sources (https:/wss:) are kept so apps can load scripts, styles and
 * assets from CDNs and connect to their own backends. form-action is locked
 * to 'none' so a rogue app can't silently POST data out via an HTML form.
 */
export const VIEW_IFRAME_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval' https: blob:",
  'worker-src blob: https:',
  "style-src 'unsafe-inline' https: data:",
  'img-src https: data: blob:',
  'font-src https: data:',
  'media-src https: data: blob:',
  'connect-src https: wss:',
  'frame-src https:',
  "object-src 'none'",
  "form-action 'none'",
  "base-uri 'self'",
].join('; ');

/**
 * Build the View iframe CSP from the resource's structured `_meta.ui.csp`
 * declaration (spec SEP-1865: connectDomains / resourceDomains / frameDomains
 * / baseUriDomains). Returns undefined when the metadata carries no CSP —
 * callers fall back to the permissive VIEW_IFRAME_CSP.
 *
 * resourceDomains cover where bundled JS/CSS/assets are served from, so they
 * feed script/style/img/font/media sources; connectDomains feed connect-src;
 * frameDomains feed frame-src; baseUriDomains feed base-uri.
 */
export function cspFromResourceMeta(meta: unknown): string | undefined {
  const csp = (meta as { csp?: Record<string, unknown> } | undefined)?.csp;
  if (!csp || typeof csp !== 'object') { return undefined; }
  const domains = (key: string): string => {
    const list = csp[key];
    return Array.isArray(list) ? list.filter((d): d is string => typeof d === 'string').join(' ') : '';
  };
  const resources = domains('resourceDomains');
  return [
    "default-src 'none'",
    `script-src 'unsafe-inline' 'unsafe-eval' blob: ${resources}`.trim(),
    `worker-src blob: ${resources}`.trim(),
    `style-src 'unsafe-inline' data: ${resources}`.trim(),
    `img-src data: blob: ${resources}`.trim(),
    `font-src data: ${resources}`.trim(),
    `media-src data: blob: ${resources}`.trim(),
    `connect-src ${domains('connectDomains') || "'none'"}`,
    `frame-src ${domains('frameDomains') || "'none'"}`,
    "object-src 'none'",
    "form-action 'none'",
    `base-uri ${domains('baseUriDomains') || "'none'"}`,
  ].join('; ');
}

// ─── Pure helpers over MCP metadata ───────────────────────────────────────────

interface McpToolDefinition {
  name?: string;
  description?: string;
  inputSchema?: unknown;
  _meta?: {
    ui?: { resourceUri?: string; visibility?: Array<'model' | 'app'> };
    'ui/resourceUri'?: string;  // deprecated pre-GA format
  };
}

/** Extract the `ui://` resource URI from an MCP tool definition, if any. */
export function toolUiResourceUri(definition: unknown): string | undefined {
  const def = definition as McpToolDefinition | undefined;
  const uri = def?._meta?.ui?.resourceUri ?? def?._meta?.['ui/resourceUri'];
  return typeof uri === 'string' && uri.startsWith('ui://') ? uri : undefined;
}

/** True when the tool may be called by the View (spec: visibility "app"). */
export function callableByApp(definition: unknown): boolean {
  const def = definition as McpToolDefinition | undefined;
  const visibility = def?._meta?.ui?.visibility;
  return !visibility || visibility.includes('app');
}

/**
 * Recover `structuredContent` from Bob's flattened MCP tool result text.
 *
 * `runToolWithRestart` pushes `[...textItems, JSON.stringify(structuredContent)]
 * .join('  ')` — so when structured content exists it is the LAST content
 * entry: a double-space-separated trailing JSON value. We scan the
 * double-space boundaries from the end and return the first suffix that
 * parses as a JSON object or array.
 */
export function extractStructuredContent(flattened: string): unknown {
  if (typeof flattened !== 'string') { return undefined; }
  let idx = flattened.length;
  while ((idx = flattened.lastIndexOf('  ', idx - 1)) !== -1) {
    const candidate = flattened.slice(idx + 2);
    if (!candidate.startsWith('{') && !candidate.startsWith('[')) { continue; }
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object') { return parsed; }
    } catch { /* not JSON — keep scanning */ }
  }
  return undefined;
}

/** Map a raw MCP result to the `tool-result` params sent to the View. */
export function rawToParams(raw: any): ToolResultParams {
  const { content, structuredContent, _meta, isError } = raw ?? {};
  return {
    content: Array.isArray(content) ? content : [],
    ...(structuredContent !== undefined && { structuredContent }),
    ...(_meta !== undefined && { _meta }),
    ...(isError && { isError }),
  };
}

/** Tool arguments may arrive as an object or as a raw JSON string. */
export function normalizeArgs(args: unknown): Record<string, any> {
  if (typeof args === 'string') {
    try {
      const parsed = JSON.parse(args);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  return args && typeof args === 'object' ? (args as Record<string, any>) : {};
}

/** Registry key of an app: host-dependent pair (IDE: taskId:toolId, desktop: server:tool). */
export function appKey(a: string, b: string): string {
  return `${a}:${b}`;
}

/** JSON.stringify for logging: never throws, truncated to `max` chars. */
export function safeJson(value: unknown, max = 300): string {
  try {
    const s = JSON.stringify(value);
    if (s === undefined) { return String(value); }
    return s.length > max ? `${s.slice(0, max)}… (${s.length} chars)` : s;
  } catch {
    return String(value);
  }
}

// ─── Host document ────────────────────────────────────────────────────────────

/** JSON-stringify with `</script` escaped so the value can be inlined in HTML. */
export function jsonForHtml(value: unknown): string {
  return JSON.stringify(value).replace(/<\//g, '<\\/');
}

/** Escape a string for safe use inside an HTML attribute or <title>. */
export function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/** Configuration embedded in the panel document for appBridge.ts. */
export interface BridgeConfig {
  appHtml: string;
  hostInfo: { name: string; version: string };
  capabilities: Record<string, unknown>;
  hostContext: Record<string, unknown>;
  sandbox: string;
  csp: string;
  /** Script-source origin allowed by the host document's script-src (webview cspSource / custom scheme). */
  webviewCspSource: string;
}

// Host document CSP. The host document itself makes no network calls, but the
// View iframe (srcdoc) inherits this policy before its own `csp` attribute
// further restricts it — so network sources must be at least as permissive as
// the View CSP, otherwise the parent policy clamps the child.
// script-src is locked to the host script origin + 'unsafe-inline' (needed for
// the window.__MCP_APPS_CONFIG inline block); no https: wildcard for scripts here.
const HOST_DOCUMENT_CSP = (webviewCspSource: string) => [
  `default-src 'none'`,
  // 'unsafe-inline' is required for the window.__MCP_APPS_CONFIG inline script block.
  `script-src 'unsafe-inline' ${webviewCspSource}`,
  `style-src 'unsafe-inline' https: data:`,
  `img-src https: data: blob:`,
  `font-src https: data:`,
  `media-src https: data: blob:`,
  `connect-src https: wss:`,
  `worker-src blob: https:`,
  `frame-src https:`,
  `object-src 'none'`,
  `form-action 'none'`,
  `base-uri 'none'`,
].join('; ');

/**
 * Build the panel document that hosts one MCP App View — shared by the IDE
 * webview panel and the desktop BrowserWindow. The document embeds
 * `window.__MCP_APPS_CONFIG` and loads the bundled official AppBridge
 * (`out/mcp/appBridge.js`, resolved by the caller to a URL its host can load:
 * a webview URI in the IDE, a custom-scheme URL on the desktop). Everything
 * protocol-related is handled by the SDK; this document only bootstraps it.
 */
export function buildAppPanelDocument(config: BridgeConfig, bridgeScriptSrc: string, title: string): string {
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>${escapeHtmlAttr(title)}</title>
<meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttr(HOST_DOCUMENT_CSP(config.webviewCspSource))}">
<style>
  html, body { margin: 0; padding: 0; height: 100%; background: var(--vscode-editor-background, #fff); }
</style>
</head>
<body>
<script>window.__MCP_APPS_CONFIG = ${jsonForHtml(config)};</script>
<script src="${escapeHtmlAttr(bridgeScriptSrc)}"></script>
</body>
</html>`;
}
