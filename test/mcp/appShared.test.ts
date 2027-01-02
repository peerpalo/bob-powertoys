import { describe, it, expect } from 'vitest';
import {
  cspFromResourceMeta,
  toolUiResourceUri,
  callableByApp,
  extractStructuredContent,
  rawToParams,
  normalizeArgs,
  appKey,
  safeJson,
  jsonForHtml,
  escapeHtmlAttr,
  buildAppPanelDocument,
  VIEW_IFRAME_SANDBOX,
  VIEW_IFRAME_CSP,
} from '../../src/mcp/appShared.js';

describe('cspFromResourceMeta', () => {
  it('returns undefined without usable metadata', () => {
    expect(cspFromResourceMeta(undefined)).toBeUndefined();
    expect(cspFromResourceMeta({})).toBeUndefined();
    expect(cspFromResourceMeta({ csp: 'nope' })).toBeUndefined();
    expect(cspFromResourceMeta({ csp: null })).toBeUndefined();
  });

  it('builds the CSP from the spec domain lists', () => {
    const csp = cspFromResourceMeta({ csp: {
      resourceDomains: ['https://cdn.example'],
      connectDomains: ['https://api.example'],
      frameDomains: ['https://embed.example'],
      baseUriDomains: ['https://base.example'],
    } })!;
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain('script-src ' + `'unsafe-inline' 'unsafe-eval' blob: https://cdn.example`);
    expect(csp).toContain('connect-src https://api.example');
    expect(csp).toContain('frame-src https://embed.example');
    expect(csp).toContain('base-uri https://base.example');
    expect(csp).toContain("form-action 'none'");
  });

  it("falls back to 'none' for missing domain lists and filters non-strings", () => {
    const csp = cspFromResourceMeta({ csp: { resourceDomains: [42, 'https://ok.example'] } })!;
    expect(csp).toContain('script-src ' + `'unsafe-inline' 'unsafe-eval' blob: https://ok.example`);
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain("frame-src 'none'");
    expect(csp).toContain("base-uri 'none'");
  });
});

describe('toolUiResourceUri', () => {
  it('reads the spec format, the deprecated format, and rejects non-ui:// values', () => {
    expect(toolUiResourceUri({ _meta: { ui: { resourceUri: 'ui://apps/x' } } })).toBe('ui://apps/x');
    expect(toolUiResourceUri({ _meta: { 'ui/resourceUri': 'ui://old' } })).toBe('ui://old');
    expect(toolUiResourceUri({ _meta: { ui: { resourceUri: 'https://not-ui' } } })).toBeUndefined();
    expect(toolUiResourceUri({ _meta: { ui: { resourceUri: 42 } } })).toBeUndefined();
    expect(toolUiResourceUri({})).toBeUndefined();
    expect(toolUiResourceUri(undefined)).toBeUndefined();
  });
});

describe('callableByApp', () => {
  it('defaults to callable, honours the visibility list', () => {
    expect(callableByApp({})).toBe(true);
    expect(callableByApp({ _meta: { ui: { visibility: ['app'] } } })).toBe(true);
    expect(callableByApp({ _meta: { ui: { visibility: ['model'] } } })).toBe(false);
    expect(callableByApp(undefined)).toBe(true);
  });
});

describe('extractStructuredContent', () => {
  it('recovers the trailing JSON object from the flattened text', () => {
    expect(extractStructuredContent('some text  {"rows":3}')).toEqual({ rows: 3 });
    expect(extractStructuredContent('a  b  [1,2]')).toEqual([1, 2]);
  });

  it('returns undefined for non-JSON or non-string input', () => {
    expect(extractStructuredContent('no json here  plain')).toBeUndefined();
    expect(extractStructuredContent('value  "quoted"')).toBeUndefined();   // JSON primitives are not objects
    expect(extractStructuredContent('value  42')).toBeUndefined();
    expect(extractStructuredContent(undefined as any)).toBeUndefined();
    expect(extractStructuredContent('{ "unterminated"')).toBeUndefined();
  });
});

describe('rawToParams', () => {
  it('maps a full raw MCP result', () => {
    expect(rawToParams({ content: ['x'], structuredContent: { a: 1 }, _meta: { ui: 1 }, isError: true }))
      .toEqual({ content: ['x'], structuredContent: { a: 1 }, _meta: { ui: 1 }, isError: true });
  });

  it('normalises missing pieces', () => {
    expect(rawToParams({})).toEqual({ content: [] });
    expect(rawToParams(undefined)).toEqual({ content: [] });
    expect(rawToParams({ content: 'not-an-array', isError: false })).toEqual({ content: [] });
  });
});

describe('normalizeArgs', () => {
  it('passes objects through, parses JSON strings, and falls back to {}', () => {
    expect(normalizeArgs({ a: 1 })).toEqual({ a: 1 });
    expect(normalizeArgs('{"a":1}')).toEqual({ a: 1 });
    expect(normalizeArgs('not json')).toEqual({});
    expect(normalizeArgs('"scalar"')).toEqual({});
    expect(normalizeArgs(null)).toEqual({});
    expect(normalizeArgs(42)).toEqual({});
  });
});

describe('small helpers', () => {
  it('appKey joins with a colon', () => {
    expect(appKey('srv', 'tool')).toBe('srv:tool');
  });

  it('safeJson never throws, truncates, and stringifies the unstringifiable', () => {
    expect(safeJson({ a: 1 })).toBe('{"a":1}');
    expect(safeJson(undefined)).toBe('undefined');
    const circular: any = {}; circular.self = circular;
    expect(safeJson(circular)).toBe(String(circular));
    const long = 'x'.repeat(400);
    expect(safeJson(long)).toBe('"' + 'x'.repeat(299) + '… (402 chars)');
  });

  it('jsonForHtml escapes closing script tags', () => {
    expect(jsonForHtml({ s: '</script>' })).toBe('{"s":"<\\/script>"}');
  });

  it('escapeHtmlAttr escapes attribute-breaking characters', () => {
    expect(escapeHtmlAttr('a"b&c<d')).toBe('a&quot;b&amp;c&lt;d');
  });
});

describe('buildAppPanelDocument', () => {
  const config = {
    appHtml: '<p>hello</p>',
    hostInfo: { name: 'test', version: '1' },
    capabilities: { caps: true },
    hostContext: { theme: 'dark' },
    sandbox: 'allow-scripts',
    csp: "default-src 'none'",
    webviewCspSource: 'https://vscode-webview.test',
  };

  it('embeds the config, the CSP, the bridge script, and the title', () => {
    const doc = buildAppPanelDocument(config, 'https://bridge.test/appBridge.js', 'My <App>');
    expect(doc).toContain('<title>My &lt;App></title>');
    expect(doc).toContain('script-src ' + `'unsafe-inline' https://vscode-webview.test`);
    expect(doc).toContain('window.__MCP_APPS_CONFIG = ');
    expect(doc).toContain('<p>hello<\\/p>');  // JSON-embedded with </ escaped
    expect(doc).toContain('<script src="https://bridge.test/appBridge.js">');
  });

  it('escapes </script> inside the embedded config', () => {
    const doc = buildAppPanelDocument({ ...config, appHtml: '</script><b>x</b>' }, 'https://b.js', 't');
    expect(doc).not.toContain('</script><b>');
  });

  it('exports the shared View sandbox and fallback CSP constants', () => {
    expect(VIEW_IFRAME_SANDBOX).toContain('allow-scripts');
    expect(VIEW_IFRAME_CSP).toContain("default-src 'none'");
    expect(VIEW_IFRAME_CSP).toContain("form-action 'none'");
  });
});
