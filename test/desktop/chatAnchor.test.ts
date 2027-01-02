// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * chatAnchor.ts is the browser role of the desktop bundle: it keeps one
 * placeholder <div> per tool invocation anchored under that invocation's
 * chat entry and reports rects to the main process via
 * window.bobDesktopApi.message. The module reads the api at import, so the
 * harness (fake api, synchronous rAF, geometry mocks) is installed BEFORE
 * the dynamic import below.
 *
 * The started module's state (toolClaims) survives across tests — every
 * test therefore uses its own toolKey (see `seq`).
 */

const MSG = '__bobPtChatApp';
const sent: any[] = [];
let registrations = 0;
let hostCallback: ((message: any) => void) | undefined;

(window as any).bobDesktopApi = {
  message: {
    send: (message: unknown) => sent.push(message),
    onReceive: (callback: (message: any) => void) => { registrations++; hostCallback = callback; },
  },
};

// Synchronous rAF: rect reports flush deterministically at anchor time.
(globalThis as any).requestAnimationFrame = (cb: (t: number) => void) => { cb(0); return 0; };

// happy-dom's getComputedStyle does not reflect inline styles — serve the
// properties chatAnchor reads (overflowY drives scroll-area detection and
// the message column, padding drives content boxes).
vi.spyOn(window, 'getComputedStyle').mockImplementation(((el: any) => ({
  overflowY: el?.style?.overflowY ?? '',
  paddingLeft: el?.style?.paddingLeft ?? '0px',
  paddingRight: el?.style?.paddingRight ?? '0px',
})) as any);

// Geometry: happy-dom's rects are all-zero — install per-element rects.
function setRect(el: Element, r: Partial<DOMRect>): void {
  (el as any).getBoundingClientRect = () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, ...r });
}

let started = false;
async function loadAnchor(): Promise<void> {
  if (!started) { started = true; await import('../../src/desktop/chatAnchor.js'); }
}

interface ChatDom { scroll: HTMLElement; list: HTMLElement; boxes: HTMLElement[]; icons: HTMLElement[] }

/** A minimal Bob chat: scroll container → message list → tool-entry boxes. */
function buildChat(labels: string[]): ChatDom {
  document.body.innerHTML = '';
  const scroll = document.createElement('div');
  scroll.style.overflowY = 'auto';
  const list = document.createElement('div');
  list.style.overflowY = 'auto';   // the message-list wrapper is itself scrollable (messageColumn relies on it)
  const boxes: HTMLElement[] = [];
  const icons: HTMLElement[] = [];
  for (const label of labels) {
    const box = document.createElement('div');
    box.className = 'overflow-hidden';
    const row = document.createElement('div');
    row.className = 'flex items-start gap-2';
    const icon = document.createElement('span');
    const labelSpan = document.createElement('span');
    labelSpan.className = 'font-medium';
    labelSpan.textContent = label;
    row.append(icon, labelSpan);
    box.appendChild(row);
    list.appendChild(box);
    boxes.push(box);
    icons.push(icon);
  }
  scroll.appendChild(list);
  document.body.appendChild(scroll);
  return { scroll, list, boxes, icons };
}

let seq = 0;
const usedIds = new Set<string>();
function anchor(inlineId: string, height = 200): void {
  usedIds.add(inlineId);
  hostCallback!({
    type: MSG, cmd: 'anchor',
    spec: { inlineId, toolKey: `sheet-music:play-sheet-music#${seq}`, toolName: 'play-sheet-music', serverName: 'sheet-music', height },
  });
}

const anchoredMsgs = () => sent.filter(m => m.cmd === 'anchored');
const rectMsgs = (inlineId: string) => sent.filter(m => m.cmd === 'rect' && m.inlineId === inlineId);
const placeholders = () => Array.from(document.querySelectorAll<HTMLElement>('.bob-pt-inline-app'));

beforeEach(() => { sent.length = 0; seq++; });
afterEach(() => {
  // anchored/pending apps survive across tests (the module starts once per
  // window) — remove them so they cannot re-anchor into a later test's DOM
  for (const id of usedIds) { hostCallback!({ type: MSG, cmd: 'remove', inlineId: id }); }
  usedIds.clear();
});

describe('chatAnchor lifecycle', () => {
  it('starts once per window and ignores foreign messages', async () => {
    await loadAnchor();
    expect(registrations).toBe(1);
    // re-evaluation of the module: the __bobPtChatAnchor guard blocks a second start
    vi.resetModules();
    await import('../../src/desktop/chatAnchor.js');
    expect(registrations).toBe(1);

    hostCallback!(null);
    hostCallback!({ type: 'other' });
    hostCallback!({ type: MSG, cmd: 'wat' });
    hostCallback!({ type: MSG, cmd: 'anchor' });                 // no spec
    hostCallback!({ type: MSG, cmd: 'remove', inlineId: 42 });   // not a string
    expect(sent).toHaveLength(0);
  });

  it('does nothing without bobDesktopApi', async () => {
    await loadAnchor();
    delete (window as any).bobDesktopApi;
    vi.resetModules();
    await expect(import('../../src/desktop/chatAnchor.js')).resolves.toBeDefined();
    expect(registrations).toBe(1);   // no new registration
  });
});

describe('chatAnchor anchoring', () => {
  it('inserts the placeholder under the matching entry and reports ordinal, label and rect', async () => {
    await loadAnchor();
    const { boxes } = buildChat(['Ran Play Sheet Music (sheet-music)']);
    anchor('1');

    const ph = placeholders()[0];
    expect(ph).toBeTruthy();
    expect(ph.style.height).toBe('200px');
    expect(ph.previousElementSibling).toBe(boxes[0]);    // right after the entry box, not the header row
    expect(anchoredMsgs()).toEqual([{
      type: MSG, cmd: 'anchored', inlineId: '1', ordinal: 0, label: 'Ran Play Sheet Music (sheet-music)',
    }]);
    // the initial rect report went out (degenerate geometry — no rects mocked)
    expect(rectMsgs('1')).toHaveLength(1);
    expect(rectMsgs('1')[0].rect).toMatchObject({ x: 0, y: 0, width: 0, height: 0 });
  });

  it('claims successive ordinals for repeated invocations of the same tool', async () => {
    await loadAnchor();
    const { boxes } = buildChat([
      'Ran Play Sheet Music (sheet-music)',
      'Running Play Sheet Music (sheet-music)',
    ]);
    anchor('1');
    anchor('2');
    const phs = placeholders();
    expect(phs).toHaveLength(2);
    expect(phs[0].previousElementSibling).toBe(boxes[0]);
    expect(phs[1].previousElementSibling).toBe(boxes[1]);
    expect(anchoredMsgs().map(m => [m.inlineId, m.ordinal])).toEqual([['1', 0], ['2', 1]]);
  });

  it('exact entry labels win over prose mentions; footer labels outside the scroll area never match', async () => {
    await loadAnchor();
    const { boxes, list } = buildChat(['Ran Play Sheet Music (sheet-music)']);
    // assistant prose mentioning the tool, inside its own box in the scroll area
    const proseBox = document.createElement('div');
    proseBox.className = 'overflow-hidden';
    proseBox.innerHTML = '<span class="font-medium">I will run play sheet music from the sheet-music server now</span>';
    list.appendChild(proseBox);
    // the fixed footer renders the same label OUTSIDE the scroll container
    const footer = document.createElement('div');
    footer.innerHTML = '<span class="font-medium">Ran Play Sheet Music (sheet-music)</span>';
    document.body.appendChild(footer);

    anchor('1');
    expect(placeholders()[0].previousElementSibling).toBe(boxes[0]);  // exact match, not the prose box
    expect(anchoredMsgs()[0].ordinal).toBe(0);

    // a label span without the font-medium token does not match either
    hostCallback!({ type: MSG, cmd: 'remove', inlineId: '1' });
    document.querySelector('span.font-medium')!.classList.remove('font-medium');
    anchor('2');
    expect(anchoredMsgs().find(m => m.inlineId === '2')).toBeUndefined();
    hostCallback!({ type: MSG, cmd: 'remove', inlineId: '2' });   // stop the pending retries
  });

  it('falls back to loose matching for translated labels', async () => {
    await loadAnchor();
    const { boxes } = buildChat(['Esecuzione di play sheet music (sheet-music)']);
    anchor('1');
    expect(anchoredMsgs()).toHaveLength(1);
    expect(placeholders()[0].previousElementSibling).toBe(boxes[0]);
  });

  it('waits for the entry to render, then anchors (retry)', async () => {
    await loadAnchor();
    const chat = buildChat([]);          // the entry has not rendered yet
    anchor('1');
    expect(anchoredMsgs()).toHaveLength(0);
    expect(placeholders()).toHaveLength(0);  // the placeholder exists in memory only — it enters the document once anchored

    const box = document.createElement('div');
    box.className = 'overflow-hidden';
    box.innerHTML = '<span class="font-medium">Ran Play Sheet Music (sheet-music)</span>';
    chat.list.appendChild(box);

    await vi.waitFor(() => expect(anchoredMsgs()).toHaveLength(1), { timeout: 5_000 });
    expect(anchoredMsgs()[0].ordinal).toBe(0);
  });

  it('re-anchors at the same (clamped) ordinal after React removes the placeholder', async () => {
    await loadAnchor();
    const { boxes, list } = buildChat([
      'Ran Play Sheet Music (sheet-music)',
      'Ran Play Sheet Music (sheet-music)',
    ]);
    anchor('1');
    anchor('2');
    const phs = placeholders();
    const [ph1, ph2] = phs;
    ph1.remove();
    ph2.remove();
    expect(placeholders()).toHaveLength(0);

    window.dispatchEvent(new Event('scroll'));    // triggers a report pass
    expect(ph1.isConnected).toBe(true);
    expect(ph2.isConnected).toBe(true);
    expect(ph1.previousElementSibling).toBe(boxes[0]);
    expect(ph2.previousElementSibling).toBe(boxes[1]);

    // chat switched to a single entry: ordinal 1 clamps to 0 (wait out the
    // re-anchor rate limit first — REANCHOR_MIN_INTERVAL_MS is 300ms)
    list.removeChild(boxes[1]);
    ph2.remove();
    await new Promise(resolve => setTimeout(resolve, 350));
    window.dispatchEvent(new Event('scroll'));
    expect(ph2.isConnected).toBe(true);
    expect(ph2.previousElementSibling).toBe(boxes[0]);   // ordinal 1 clamped to 0
  });

  it('resets the claim count when the chat was switched (fewer entries than claimed)', async () => {
    await loadAnchor();
    buildChat([
      'Ran Play Sheet Music (sheet-music)',
      'Ran Play Sheet Music (sheet-music)',
    ]);
    anchor('1');
    anchor('2');                       // claims are now at 2
    const chat = buildChat(['Ran Play Sheet Music (sheet-music)']);   // new chat, one entry
    anchor('3');                       // claims (2) > boxes (1) → reset, still waits for its entry
    expect(anchoredMsgs().find(m => m.inlineId === '3')).toBeUndefined();

    const box2 = document.createElement('div');
    box2.className = 'overflow-hidden';
    box2.innerHTML = '<span class="font-medium">Ran Play Sheet Music (sheet-music)</span>';
    chat.list.appendChild(box2);

    await vi.waitFor(() => {
      const m = anchoredMsgs().find(x => x.inlineId === '3');
      expect(m).toBeTruthy();
      expect(m.ordinal).toBe(1);       // next entry of the NEW list, not the stale claim 2
    }, { timeout: 5_000 });
  });

  it('removes the placeholder on the remove command', async () => {
    await loadAnchor();
    buildChat(['Ran Play Sheet Music (sheet-music)']);
    anchor('1');
    expect(placeholders()).toHaveLength(1);

    hostCallback!({ type: MSG, cmd: 'remove', inlineId: '1' });
    expect(placeholders()).toHaveLength(0);
    const before = rectMsgs('1').length;
    window.dispatchEvent(new Event('scroll'));
    expect(rectMsgs('1').length).toBe(before);   // no further reports for a removed app
    hostCallback!({ type: MSG, cmd: 'remove', inlineId: 'unknown' });   // no-op
  });
});

describe('chatAnchor rect reporting', () => {
  it('aligns the rect to the entry icon and the message column, clamped at the chat input', async () => {
    await loadAnchor();
    const { scroll, list, boxes, icons } = buildChat(['Ran Play Sheet Music (sheet-music)']);

    // geometry: message column, entry icon, the placeholder, and the input barrier
    setRect(scroll, { left: 20, bottom: 800 });
    Object.defineProperty(scroll, 'clientWidth', { value: 600, configurable: true });
    setRect(list, { left: 40 });
    Object.defineProperty(list, 'clientWidth', { value: 500, configurable: true });
    setRect(icons[0], { left: 30, width: 10 });

    const input = document.createElement('textarea');
    setRect(input, { top: 250, height: 30, width: 400 });       // the chat input, below the app
    const tiny = document.createElement('textarea');
    setRect(tiny, { top: 300, height: 10, width: 400 });        // Monaco's hidden textarea — filtered
    const above = document.createElement('div');
    above.setAttribute('contenteditable', 'true');
    setRect(above, { top: 50, height: 30, width: 400 });        // above the app — ignored
    document.body.append(input, tiny, above);

    anchor('1', 200);
    const ph = placeholders()[0];
    expect(ph).toBeTruthy();
    expect(ph.previousElementSibling).toBe(boxes[0]);
    setRect(ph, { top: 100, height: 200 });
    window.dispatchEvent(new Event('scroll'));

    const rects = rectMsgs('1').map(m => m.rect);
    expect(rects[rects.length - 1]).toEqual({ x: 30, y: 100, width: 510, height: 150 });
  });
});
