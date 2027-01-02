/**
 * Chat anchor controller for inline MCP Apps — the BROWSER role of the
 * single desktop bundle (out/desktop.js, entry src/desktop/desktop.ts),
 * injected as source text into the Bob Desktop chat renderer via
 * webContents.executeJavaScript by src/desktop/mcpApps.ts (executeJavaScript
 * is not subject to the page's CSP, which otherwise blocks foreign iframes
 * and scripts). The bundle's other roles must not run here — that is the
 * dispatcher's job, not this module's.
 *
 * Job: keep one placeholder <div> per tool INVOCATION anchored "just under"
 * that invocation's chat entry (the "Ran Play Sheet Music (sheet-music)"
 * row) and report its bounding rect to the main process, which positions a
 * WebContentsView over it — the same trick VS Code webviews use. Every
 * invocation gets its own app: a repeated call adds a new placeholder under
 * the NEW entry and leaves the previous apps where they are.
 *
 * Anchoring: each app claims an ENTRY ORDINAL — its position (0-based,
 * document order) among the tool's entries. The first app claims entry 0,
 * the next entry 1, and so on; a new app WAITS until its entry has rendered
 * before anchoring (the entry may lag the tool result). Entries accumulate
 * in order, so ordinals stay stable across React re-renders; re-anchoring
 * after React removed the placeholder re-targets the same ordinal (clamped).
 * When the DOM has fewer entries than claimed (chat switched or truncated),
 * the claim count resets — new invocations then claim from the current list.
 *
 * Matching: only exact tool-label spans count — Bob renders
 * `Ran {Title Cased tool name} ({server})` (resolveToolLabel + qti in the
 * runtime bundle) in a span carrying the 'font-medium' token. Assistant
 * prose merely MENTIONING the tool ("…I ran play sheet music…") also
 * contains the name and sits BELOW the entry, so a loose contains-match
 * wins the "last match" rule and anchors the app after the assistant
 * message — at the bottom of the chat. The loose match is only a fallback
 * (translated labels / server display names), still requiring the
 * 'font-medium' label token and the server name.
 *
 * The placeholder is inserted AFTER the entry's box — the
 * FlatExpandableMessage container, recognizable by its 'overflow-hidden'
 * class token and a BLOCK container. It must NOT be inserted next to the
 * header row: the header's parent is a flex row, and a sibling there becomes
 * a flex item BESIDE the label (the app would overlap the "Ran …" row and
 * drift on every reflow).
 *
 * Rect reporting: the view is positioned over the rect we report, so the
 * placeholder's box and the reported rect are decoupled — vertical extent
 * from the placeholder (where the space is reserved), left edge at the
 * anchored entry's tool icon (the first element of the entry's header row),
 * right
 * edge at the message column's right, and the bottom clamped so the view
 * never covers the chat input (a WebContentsView is always above the page,
 * so clipping is the only tool for z-order).
 *
 * Transport: window.bobDesktopApi.message (the desktop preload's ipc bridge).
 * Messages are piggybacked on the `app:message` channel with a private type
 * (`__bobPtChatApp`); both the desktop runtime (per-type handler maps, no
 * default) and the React app ignore unknown types, so the channel is
 * side-effect free for them.
 */

interface AnchorSpec {
  /** Unique id of the inline panel (the view's webContents id) — one per invocation. */
  inlineId: string;
  /** Tool identity (server:tool) — shared by all invocations of the tool. */
  toolKey: string;
  /** Raw MCP tool name, e.g. "play-sheet-music". */
  toolName: string;
  /** MCP server id, e.g. "sheet-music". */
  serverName: string;
  /** Placeholder height in px (the app's height). */
  height: number;
}

interface RectMsg { x: number; y: number; width: number; height: number }

interface DesktopApi {
  message: {
    send(message: unknown): void;
    onReceive(callback: (message: any) => void): () => void;
  };
}

const MSG_TYPE = '__bobPtChatApp';
const REANCHOR_MIN_INTERVAL_MS = 300;
const INITIAL_ANCHOR_ATTEMPTS = 25;
const INITIAL_ANCHOR_DELAY_MS = 400;
const HEARTBEAT_MS = 1000;

interface TrackedApp {
  spec: AnchorSpec;
  /** The placeholder element reserving layout space under the tool entry. */
  placeholder: HTMLElement;
  /** This invocation's entry ordinal (0-based, document order); -1 until first anchored. */
  ordinal: number;
  /** Anchor found at least once (stops the initial retry timer). */
  anchored: boolean;
  lastAnchorAttempt: number;
}

function start(api: DesktopApi): void {
  /** inlineId → app (one per invocation). */
  const apps = new Map<string, TrackedApp>();
  /** toolKey → number of entries already claimed by hosted apps (current DOM generation). */
  const toolClaims = new Map<string, number>();
  let rafScheduled = false;

  // ─── Tool-entry matching ───────────────────────────────────────────────

  function humanize(name: string): string {
    return String(name).replace(/[-_]+/g, ' ').replace(/\S+/g, (w) => w.charAt(0).toUpperCase() + w.slice(1));
  }

  /**
   * True when el is inside the chat's scrollable messages area. The fixed
   * footer strip (RunningTools / CyclingToolLabel) also renders the tool
   * label at the bottom of the view; it is an overlay OUTSIDE the scroll
   * container and must never match.
   */
  function inScrollArea(el: HTMLElement): boolean {
    for (let e = el.parentElement; e && e !== document.body; e = e.parentElement) {
      try {
        const style = window.getComputedStyle(e);
        if (style.overflowY === 'auto' || style.overflowY === 'scroll') { return true; }
      } catch { return false; }
    }
    return false;
  }

  /** The closest ancestor DIV carrying a given class token (e.g. the entry box's 'overflow-hidden'). */
  function ancestorDivWithToken(el: HTMLElement, token: string): HTMLElement | null {
    for (let e = el.parentElement; e && e !== document.body; e = e.parentElement) {
      if (e.tagName === 'DIV' && e.classList.contains(token)) { return e; }
    }
    return null;
  }

  /**
   * The tool's entry boxes in document order, deduplicated by box. Primary
   * pass: exact label text (`Ran/Running/Error from {Humanized} ({server})`)
   * on a 'font-medium' span — assistant prose mentioning the tool cannot
   * match exactly. Fallback pass (translated labels, server display names):
   * 'font-medium' spans containing the tool name AND the server name.
   */
  function entryMatches(spec: AnchorSpec): HTMLElement[] {
    const h = humanize(spec.toolName);
    const exact = [`ran ${h} (${spec.serverName})`, `running ${h} (${spec.serverName})`, `error from ${h} (${spec.serverName})`]
      .map((s) => s.toLowerCase());
    const tool = h.toLowerCase();
    const server = spec.serverName.toLowerCase();

    const collect = (loose: boolean): HTMLElement[] => {
      const boxes: HTMLElement[] = [];
      const seen = new Set<HTMLElement>();
      for (const el of Array.from(document.querySelectorAll<HTMLElement>('span'))) {
        const text = (el.textContent || '').trim();
        if (!text || text.length > 300 || !el.classList.contains('font-medium')) { continue; }
        const low = text.toLowerCase();
        if (!low.includes(tool)) { continue; }
        if (loose ? !low.includes(server) : !exact.includes(low)) { continue; }
        if (!inScrollArea(el)) { continue; }
        const box = ancestorDivWithToken(el, 'overflow-hidden');
        if (!box || seen.has(box)) { continue; }
        seen.add(box);
        boxes.push(box);
      }
      return boxes;
    };

    return collect(false).length > 0 ? collect(false) : collect(true);
  }

  // ─── Anchoring (per invocation, by entry ordinal) ──────────────────────

  function insertAfter(placeholder: HTMLElement, box: HTMLElement): void {
    box.parentElement?.insertBefore(placeholder, box.nextSibling);
  }

  /** (Re)insert the placeholder under this invocation's entry. True when anchored. */
  function anchor(app: TrackedApp): boolean {
    const boxes = entryMatches(app.spec);
    if (app.ordinal >= 0) {
      // Re-anchor after a React re-render: same ordinal (entries accumulate
      // in order), clamped when the DOM has fewer entries (chat switched).
      if (boxes.length === 0) { return false; }
      insertAfter(app.placeholder, boxes[Math.min(app.ordinal, boxes.length - 1)]);
      return true;
    }

    // First anchor: claim the next unclaimed entry. If the DOM shows fewer
    // entries than already claimed, the chat was switched/truncated — reset
    // the claim count so this invocation takes the next entry in the new list.
    let claimed = toolClaims.get(app.spec.toolKey) ?? 0;
    if (boxes.length < claimed) {
      claimed = boxes.length;
      toolClaims.set(app.spec.toolKey, claimed);
    }
    const box = boxes[claimed];
    if (!box) { return false; }  // the new entry has not rendered yet — retry
    insertAfter(app.placeholder, box);
    app.ordinal = claimed;
    toolClaims.set(app.spec.toolKey, claimed + 1);
    api.message.send({
      type: MSG_TYPE, cmd: 'anchored', inlineId: app.spec.inlineId,
      ordinal: claimed, label: (box.textContent || '').trim().slice(0, 100),
    });
    return true;
  }

  function tryAnchor(app: TrackedApp): void {
    const now = Date.now();
    if (app.placeholder.isConnected || now - app.lastAnchorAttempt < REANCHOR_MIN_INTERVAL_MS) { return; }
    app.lastAnchorAttempt = now;
    if (anchor(app)) { app.anchored = true; }
  }

  // ─── Rect reporting ────────────────────────────────────────────────────

  /** An element's content box (rect inset by its horizontal padding). */
  function contentBox(el: HTMLElement): { x: number; width: number } {
    const r = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);
    const pl = Number.parseFloat(style.paddingLeft) || 0;
    const pr = Number.parseFloat(style.paddingRight) || 0;
    return { x: Math.round(r.left + pl), width: Math.round(el.clientWidth - pl - pr) };
  }

  /**
   * The message column: the content box of the chat's scrollable area,
   * intersected with the content box of the scroll container's direct child
   * that contains the placeholder (the message-list wrapper). The result
   * aligns with where chat labels and assistant messages actually start —
   * not edge-to-edge of the panel. `bottom` is the visible bottom of the
   * scrollable area.
   */
  function messageColumn(el: HTMLElement): { x: number; width: number; bottom: number } {
    let scroll: HTMLElement | undefined;
    let wrapper: HTMLElement | undefined;
    for (let e = el.parentElement; e && e !== document.body; e = e.parentElement) {
      try {
        const style = window.getComputedStyle(e);
        if (style.overflowY === 'auto' || style.overflowY === 'scroll') {
          if (!scroll) {
            scroll = e;
          } else if (e.clientWidth > scroll.clientWidth) {
            // A bigger scroller above: the previous (deeper) scroller is the
            // message-list wrapper when it is this scroller's direct child.
            if (!wrapper && scroll.parentElement === e) { wrapper = scroll; }
            scroll = e;
          }
        }
      } catch { /* detached */ }
    }
    const container = scroll ?? (document.scrollingElement as HTMLElement | null) ?? document.documentElement;
    const outer = contentBox(container);
    const inner = wrapper && wrapper !== container ? contentBox(wrapper) : undefined;
    const x = inner ? Math.max(outer.x, inner.x) : outer.x;
    const right = inner ? Math.min(outer.x + outer.width, inner.x + inner.width) : outer.x + outer.width;
    return { x, width: Math.max(0, right - x), bottom: Math.round(container.getBoundingClientRect().bottom) };
  }

  /**
   * The top of the chat input (a Lexical contenteditable / textarea), if it
   * sits below `fromY`. The inline view is a WebContentsView — always ABOVE
   * the page — so its reported rect must be clamped to never cover the
   * input. Tiny textareas (Monaco's hidden one) are filtered by size.
   */
  function inputBarrier(fromY: number): number | null {
    let top: number | null = null;
    for (const el of Array.from(document.querySelectorAll<HTMLElement>('textarea, [contenteditable="true"]'))) {
      try {
        if (!el.isConnected) { continue; }
        const r = el.getBoundingClientRect();
        if (r.height < 24 || r.width < 200) { continue; }  // not a chat input
        if (r.top <= fromY) { continue; }                  // not below the app
        if (top === null || r.top < top) { top = r.top; }
      } catch { /* detached */ }
    }
    return top;
  }

  /**
   * Where the anchored entry's content starts — the left edge of the first
   * element in the entry's header row (the tool ICON; the label follows it).
   * The placeholder is a sibling right after the entry box, so the box is
   * reachable as the placeholder's previous element. Falls back to the label
   * span, then the entry box's content box, then the message column.
   */
  function textStartX(el: HTMLElement, fallback: number): number {
    const box = el.previousElementSibling as HTMLElement | null;
    if (!box) { return fallback; }
    const label = box.querySelector<HTMLElement>('span.font-medium');
    if (label) {
      const row = label.closest<HTMLElement>('div[class*="items-start"]');
      const icon = row?.firstElementChild as HTMLElement | null;
      if (icon) {
        const ir = icon.getBoundingClientRect();
        if (ir.width > 0) { return Math.round(ir.left); }
      }
      const lr = label.getBoundingClientRect();
      if (lr.width > 0) { return Math.round(lr.left); }
    }
    return contentBox(box).x;
  }

  function rectOf(el: HTMLElement): RectMsg {
    const r = el.getBoundingClientRect();
    const col = messageColumn(el);
    const x = textStartX(el, col.x);
    const width = Math.max(0, col.x + col.width - x);
    let height = r.height;
    const barrier = Math.min(col.bottom, inputBarrier(r.top) ?? Number.POSITIVE_INFINITY);
    if (r.top + height > barrier) { height = barrier - r.top; }
    return { x, y: Math.round(r.top), width, height: Math.round(Math.max(0, height)) };
  }

  function reportAll(): void {
    for (const app of apps.values()) {
      if (!app.placeholder.isConnected) { tryAnchor(app); }
      const rect = app.placeholder.isConnected ? rectOf(app.placeholder) : null;
      api.message.send({ type: MSG_TYPE, cmd: 'rect', inlineId: app.spec.inlineId, rect });
    }
  }

  function scheduleReport(): void {
    if (rafScheduled) { return; }
    rafScheduled = true;
    requestAnimationFrame(() => { rafScheduled = false; reportAll(); });
  }

  // ─── Lifecycle ─────────────────────────────────────────────────────────

  /** Catches reflow-driven size changes that produce no DOM mutation (window resize is covered separately). */
  const resizeObserver = new ResizeObserver(scheduleReport);

  function makePlaceholder(spec: AnchorSpec): HTMLElement {
    const ph = document.createElement('div');
    ph.className = 'bob-pt-inline-app';
    ph.style.cssText = `width:100%;height:${spec.height}px;margin:4px 0;box-sizing:border-box;`;
    try { resizeObserver.observe(ph); } catch { /* detached */ }
    return ph;
  }

  function anchorApp(spec: AnchorSpec): void {
    const app: TrackedApp = { spec, placeholder: makePlaceholder(spec), ordinal: -1, anchored: false, lastAnchorAttempt: 0 };
    apps.set(spec.inlineId, app);
    if (!anchor(app)) {
      // The entry may not be rendered yet (the tool result still streaming
      // to the UI) — retry until it appears, then let the observer take over.
      let attempts = 0;
      const retry = () => {
        if (!apps.get(spec.inlineId) || app.anchored) { return; }
        tryAnchor(app);
        scheduleReport();
        if (!app.anchored && ++attempts < INITIAL_ANCHOR_ATTEMPTS) { setTimeout(retry, INITIAL_ANCHOR_DELAY_MS); }
      };
      setTimeout(retry, INITIAL_ANCHOR_DELAY_MS);
    }
    scheduleReport();
  }

  function removeApp(inlineId: string): void {
    const app = apps.get(inlineId);
    if (!app) { return; }
    apps.delete(inlineId);
    try { resizeObserver.unobserve(app.placeholder); } catch { /* detached */ }
    app.placeholder.remove();
  }

  api.message.onReceive((message: any) => {
    if (!message || message.type !== MSG_TYPE) { return; }
    if (message.cmd === 'anchor' && message.spec) { anchorApp(message.spec as AnchorSpec); }
    else if (message.cmd === 'remove' && typeof message.inlineId === 'string') { removeApp(message.inlineId); }
  });

  // React re-renders (childList is enough; the placeholder itself never
  // changes), chat scrolling (capture: containers scroll, not the window),
  // window resizes, reflow-driven placeholder size changes, and a slow
  // heartbeat as the safety net all trigger a rect re-report.
  const observer = new MutationObserver(scheduleReport);
  observer.observe(document.body, { childList: true, subtree: true });
  window.addEventListener('scroll', scheduleReport, true);
  window.addEventListener('resize', scheduleReport);
  window.setInterval(scheduleReport, HEARTBEAT_MS);
}

const api = (window as unknown as { bobDesktopApi?: DesktopApi }).bobDesktopApi;
const anchorWindow = window as unknown as { __bobPtChatAnchor?: boolean };
if (api?.message && !anchorWindow.__bobPtChatAnchor) {
  anchorWindow.__bobPtChatAnchor = true;
  start(api);
}
