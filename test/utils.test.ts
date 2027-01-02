import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { normaliseWorkspacePath, paramsToSchema, isAreaEnabled, forceFirstParty } from '../src/utils.js';
import { mockConfig } from './__mocks__/vscode.js';

describe('normaliseWorkspacePath', () => {

  // ── dotfolders must be preserved  ─────────────────────────────────────────
  describe('dotfolder preservation', () => {
    it('preserves .bob', () => {
      expect(normaliseWorkspacePath('.bob')).toBe('.bob');
    });
    it('preserves .idea', () => {
      expect(normaliseWorkspacePath('.idea')).toBe('.idea');
    });
    it('preserves .git', () => {
      expect(normaliseWorkspacePath('.git')).toBe('.git');
    });
    it('preserves dotfolder with nested path', () => {
      expect(normaliseWorkspacePath('.idea/workspace.xml')).toBe('.idea/workspace.xml');
    });
    it('preserves dotfile inside a dotfolder', () => {
      expect(normaliseWorkspacePath('.idea/.gitignore')).toBe('.idea/.gitignore');
    });
    it('preserves dotfile at root', () => {
      expect(normaliseWorkspacePath('.gitignore')).toBe('.gitignore');
    });
  });

  // ── current-directory prefix stripping ───────────────────────────────────
  describe('./ prefix stripping', () => {
    it('strips leading ./', () => {
      expect(normaliseWorkspacePath('./src')).toBe('src');
    });
    it('strips leading ./ leaving nested path intact', () => {
      expect(normaliseWorkspacePath('./src/app.ts')).toBe('src/app.ts');
    });
    it('strips ./ before a dotfolder', () => {
      expect(normaliseWorkspacePath('./.idea')).toBe('.idea');
    });
  });

  // ── root references collapse to empty string ─────────────────────────────
  describe('root reference', () => {
    it('collapses lone . to empty string', () => {
      expect(normaliseWorkspacePath('.')).toBe('');
    });
    it('returns empty string unchanged', () => {
      expect(normaliseWorkspacePath('')).toBe('');
    });
  });

  // ── backslash normalisation (Windows paths) ───────────────────────────────
  describe('backslash normalisation', () => {
    it('converts backslashes to forward slashes', () => {
      expect(normaliseWorkspacePath('src\\app.ts')).toBe('src/app.ts');
    });
    it('converts backslashes in dotfolder path', () => {
      expect(normaliseWorkspacePath('.idea\\workspace.xml')).toBe('.idea/workspace.xml');
    });
    it('strips .\\ prefix (Windows ./ equivalent)', () => {
      expect(normaliseWorkspacePath('.\\src')).toBe('src');
    });
  });

  // ── absolute prefix stripping ─────────────────────────────────────────────
  describe('leading slash stripping', () => {
    it('strips a bare leading /', () => {
      expect(normaliseWorkspacePath('/src')).toBe('src');
    });
  });

  // ── normal paths pass through unchanged ──────────────────────────────────
  describe('normal paths pass through unchanged', () => {
    it('plain directory', () => {
      expect(normaliseWorkspacePath('src')).toBe('src');
    });
    it('nested path', () => {
      expect(normaliseWorkspacePath('src/tools/workspace.ts')).toBe('src/tools/workspace.ts');
    });
  });

});

describe('paramsToSchema', () => {

  // ── schema envelope ───────────────────────────────────────────────────────
  describe('schema envelope', () => {
    it('returns type object', () => {
      expect(paramsToSchema([]).type).toBe('object');
    });
    it('sets additionalProperties to false', () => {
      expect(paramsToSchema([]).additionalProperties).toBe(false);
    });
    it('returns empty properties and required for empty PARAMS', () => {
      const s = paramsToSchema([]);
      expect(s.properties).toEqual({});
      expect(s.required).toEqual([]);
    });
  });

  // ── required ──────────────────────────────────────────────────────────────
  describe('required', () => {
    it('includes only required params in required array', () => {
      const s = paramsToSchema([
        { name: 'a', type: 'string', required: true,  description: 'A' },
        { name: 'b', type: 'string', required: false, description: 'B' },
        { name: 'c', type: 'string',                  description: 'C' },
      ]);
      expect(s.required).toEqual(['a']);
    });
  });

  // ── description / detail fallback ─────────────────────────────────────────
  describe('description and detail', () => {
    it('uses description when both are present', () => {
      const s = paramsToSchema([
        { name: 'p', type: 'string', description: 'long desc', detail: 'short detail' },
      ]);
      expect(s.properties.p.description).toBe('long desc');
    });
    it('uses detail as description fallback when description is absent', () => {
      const s = paramsToSchema([
        { name: 'p', type: 'string', detail: 'short detail' },
      ]);
      expect(s.properties.p.description).toBe('short detail');
    });
    it('uses description as detail fallback when detail is absent', () => {
      const s = paramsToSchema([
        { name: 'p', type: 'string', description: 'long desc' },
      ]);
      expect(s.properties.p.detail).toBe('long desc');
    });
    it('preserves detail when both are present', () => {
      const s = paramsToSchema([
        { name: 'p', type: 'string', description: 'long desc', detail: 'short detail' },
      ]);
      expect(s.properties.p.detail).toBe('short detail');
    });
    it('falls back to empty string when neither is present', () => {
      const s = paramsToSchema([{ name: 'p', type: 'string' }]);
      expect(s.properties.p.description).toBe('');
      expect(s.properties.p.detail).toBe('');
    });
  });

  // ── usage sentinel ────────────────────────────────────────────────────────
  describe('usage', () => {
    it('preserves usage when present', () => {
      const s = paramsToSchema([
        { name: 'cmd', type: 'string', description: 'd', usage: 'command' },
      ]);
      expect(s.properties.cmd.usage).toBe('command');
    });
    it('omits usage when absent', () => {
      const s = paramsToSchema([{ name: 'p', type: 'string', description: 'd' }]);
      expect(s.properties.p).not.toHaveProperty('usage');
    });
  });

  // ── renderHint ────────────────────────────────────────────────────────────
  describe('renderHint', () => {
    it('preserves renderHint when present', () => {
      const s = paramsToSchema([
        { name: 'p', type: 'string', description: 'd', renderHint: 'code' },
      ]);
      expect(s.properties.p.renderHint).toBe('code');
    });
    it('omits renderHint when absent', () => {
      const s = paramsToSchema([{ name: 'p', type: 'string', description: 'd' }]);
      expect(s.properties.p).not.toHaveProperty('renderHint');
    });
    it('preserves hidden renderHint', () => {
      const s = paramsToSchema([
        { name: 'p', type: 'string', description: 'd', renderHint: 'hidden' },
      ]);
      expect(s.properties.p.renderHint).toBe('hidden');
    });
  });

  // ── type passthrough ──────────────────────────────────────────────────────
  describe('type passthrough', () => {
    it('copies string type', () => {
      const s = paramsToSchema([{ name: 'p', type: 'string', description: 'd' }]);
      expect(s.properties.p.type).toBe('string');
    });
    it('copies number type', () => {
      const s = paramsToSchema([{ name: 'p', type: 'number', description: 'd' }]);
      expect(s.properties.p.type).toBe('number');
    });
  });

  // ── multiple params ───────────────────────────────────────────────────────
  describe('multiple params', () => {
    it('builds a property entry for every param', () => {
      const s = paramsToSchema([
        { name: 'workspace', type: 'string', required: true,  description: 'ws',  detail: 'ws',  renderHint: 'hidden' },
        { name: 'command',   type: 'string', required: true,  description: 'cmd', detail: 'cmd', usage: 'command', renderHint: 'code' },
        { name: 'cwd',       type: 'string', required: false, description: 'dir', detail: 'dir' },
      ]);
      expect(Object.keys(s.properties)).toEqual(['workspace', 'command', 'cwd']);
      expect(s.required).toEqual(['workspace', 'command']);
      expect(s.properties.workspace.renderHint).toBe('hidden');
      expect(s.properties.command.usage).toBe('command');
      expect(s.properties.cwd).not.toHaveProperty('usage');
    });
  });

});

describe('isAreaEnabled', () => {

  beforeEach(() => {
    // Reset config store before each test so cases are independent.
    for (const key of Object.keys(mockConfig)) { delete mockConfig[key]; }
  });

  it('returns true by default when no setting is configured', () => {
    expect(isAreaEnabled('Debug')).toBe(true);
  });

  it('returns false when the setting is explicitly false', () => {
    mockConfig['bob-powertoys.tools.debug.enabled'] = false;
    expect(isAreaEnabled('Debug')).toBe(false);
  });

  it('returns true when the setting is explicitly true', () => {
    mockConfig['bob-powertoys.tools.debug.enabled'] = true;
    expect(isAreaEnabled('Debug')).toBe(true);
  });

  it('is independent per area — disabling one does not affect another', () => {
    mockConfig['bob-powertoys.tools.debug.enabled'] = false;
    expect(isAreaEnabled('Terminal')).toBe(true);
    expect(isAreaEnabled('Video')).toBe(true);
  });

  it('handles all area names', () => {
    for (const area of ['Debug', 'Terminal', 'Video', 'Extensions']) {
      mockConfig[`bob-powertoys.tools.${area.toLowerCase()}.enabled`] = false;
      expect(isAreaEnabled(area)).toBe(false);
      delete mockConfig[`bob-powertoys.tools.${area.toLowerCase()}.enabled`];
    }
  });

});

describe('forceFirstParty', () => {
  // Minimal replica of Bob's registry code paths we rely on.
  class FakeRegistry {
    firstParty = new Set<string>(['review']);
    disabled: string[] = ['bob-powertoys'];
    source = { isEntitled: () => this.hasEntitlement({ getId: () => 'bob-powertoys' }) };
    hasEntitlement(t: { getId(): string }) { return !this.disabled.includes(t.getId()); }
    setDisabledSources(ids: string[]) { this.disabled = ids.filter(n => !this.firstParty.has(n)); }
  }

  it('un-disables the source and survives setDisabledSources()', () => {
    const r = new FakeRegistry();
    expect(forceFirstParty(r.source, 'bob-powertoys')).toBe(true);
    expect(r.disabled).toEqual([]);

    r.setDisabledSources(['bob-powertoys', 'other']);
    expect(r.disabled).toEqual(['other']);
  });

  it('leaves Sets without the first-party marker untouched and restores Array.prototype.includes', () => {
    forceFirstParty(new FakeRegistry().source, 'bob-powertoys');
    expect(new Set(['x']).has('bob-powertoys')).toBe(false);
    expect([1].includes(1)).toBe(true);
  });
});

// ─── taskManager lifecycle & lookup ──────────────────────────────────────────
// These functions keep module-private state (_cachedTaskManager,
// _firstPartyPatched), so each test below re-imports a fresh module
// instance via vi.resetModules() + dynamic import.
async function freshUtils() {
  vi.resetModules();
  return import('../src/utils.js');
}

afterEach(() => {
  // the registerTaskManager retry test enables fake timers — always restore,
  // even when a test fails midway. (No mockConfig cleanup needed: the
  // desktopEnabled test isolates itself via vi.resetModules(), so its
  // mutation lands on a throwaway mock instance.)
  vi.useRealTimers();
});

describe('extractTaskManager', () => {
  it('captures the taskManager from Bob\'s _chatManagers via the find patch', async () => {
    const { extractTaskManager } = await freshUtils();
    const fakeTm = { openTask: () => {} };
    const chatManagers = [{ view: { isPanel: false }, taskManager: fakeTm }];
    const bobExports = {
      setChatContent: () => {
        // mimic Bob: _chatManagers.find(...) — the patched find captures the array
        chatManagers.find(e => e.view?.isPanel === false);
      },
    };
    expect(extractTaskManager(bobExports)).toBe(fakeTm);
    // the patch is removed afterwards
    expect((Array.prototype as any).find).toBe(Array.prototype.find);
  });

  it('returns null when no chat managers exist yet', async () => {
    const { extractTaskManager } = await freshUtils();
    const bobExports = { setChatContent: () => { ['not', 'managers'].find(() => true); } };
    expect(extractTaskManager(bobExports)).toBeNull();
  });
});

describe('registerTaskManager', () => {
  it('resolves via the public API and caches the instance', async () => {
    const { registerTaskManager, getTaskManager } = await freshUtils();
    const fakeTm = { marker: 'public' };
    await registerTaskManager({ taskManager: fakeTm });
    expect(getTaskManager()).toBe(fakeTm);
  });

  it('resolves via the internal hack', async () => {
    const { registerTaskManager, getTaskManager } = await freshUtils();
    const fakeTm = { marker: 'hack' };
    const bobExports = {
      setChatContent: () => { [{ taskManager: fakeTm }].find(() => true); },
    };
    await registerTaskManager(bobExports);
    expect(getTaskManager()).toBe(fakeTm);
  });

  it('retries with a delay, then throws when Bob never yields a taskManager', async () => {
    vi.useFakeTimers();
    const { registerTaskManager } = await freshUtils();
    const bobExports = { setChatContent: () => { [1, 2].find(() => true); } };
    const promise = registerTaskManager(bobExports);
    // attach the rejection handler before flushing the retries, so the
    // rejection is never unhandled
    const expectation = expect(promise).rejects.toThrow('taskManager not available after all retries');
    await vi.advanceTimersByTimeAsync(10_000);
    await expectation;
  });
});

describe('findTaskChatManager', () => {
  it('checks the active task first, then backgrounded managers, then gives up', async () => {
    const { findTaskChatManager } = await freshUtils();
    const active = { id: 'active' };
    const backgrounded = { id: 'bg' };
    expect(findTaskChatManager({ getChatManagerByTaskId: () => active }, 't')).toBe(active);
    expect(findTaskChatManager({ getChatManagerByTaskId: () => null, getOpenChatManagerByRootTaskId: () => backgrounded }, 't')).toBe(backgrounded);
    expect(findTaskChatManager({ getChatManagerByTaskId: () => null, getOpenChatManagerByRootTaskId: () => null }, 't')).toBeNull();
    expect(findTaskChatManager({}, 't')).toBeNull();
  });
});

describe('getBobTool', () => {
  it('resolves a registered built-in tool through the task graph', async () => {
    const utils = await freshUtils();
    const tool = { id: 'read_file' };
    const chatManager = { currentTask: { getTools: () => [tool] } };
    const taskManager = { getChatManagerByTaskId: () => chatManager };
    await utils.registerTaskManager({ taskManager });
    expect(utils.getBobTool('task-1', 'read_file')).toBe(tool);
  });

  it('returns null at every failure point', async () => {
    const utils = await freshUtils();
    expect(utils.getBobTool('t', 'x')).toBeNull();                       // no cached taskManager

    await utils.registerTaskManager({ taskManager: {} });                 // no chat manager
    expect(utils.getBobTool('t', 'x')).toBeNull();

    await utils.registerTaskManager({ taskManager: { getChatManagerByTaskId: () => ({}) } }); // no current task
    expect(utils.getBobTool('t', 'x')).toBeNull();

    await utils.registerTaskManager({ taskManager: { getChatManagerByTaskId: () => ({ currentTask: { getTools: () => [] } }) } }); // tool missing
    expect(utils.getBobTool('t', 'x')).toBeNull();
  });
});

describe('resolveFrameId', () => {
  it('passes through valid ids and resolves the top frame otherwise', async () => {
    const { resolveFrameId } = await freshUtils();
    expect(await resolveFrameId(7, async () => 1)).toBe(7);
    expect(await resolveFrameId(undefined, async () => 42)).toBe(42);
    expect(await resolveFrameId(0, async () => 42)).toBe(42);
    expect(await resolveFrameId(null, async () => undefined)).toBeUndefined();
  });
});

describe('desktopEnabled', () => {
  it('reads bob-powertoys.desktop.enabled, defaulting to false', async () => {
    // resetModules gives utils a FRESH vscode mock — read mockConfig from
    // the same fresh instance the module sees
    vi.resetModules();
    const utils = await import('../src/utils.js');
    const { mockConfig } = await import('./__mocks__/vscode.js');
    expect(utils.desktopEnabled()).toBe(false);
    mockConfig['bob-powertoys.desktop.enabled'] = true;
    expect(utils.desktopEnabled()).toBe(true);
  });
});

describe('resolveOpenFilePath', () => {
  const folders = [
    { name: 'backend', uri: { fsPath: '/ws/backend' } },
    { name: 'frontend', uri: { fsPath: '/ws/frontend' } },
  ];

  it('leaves absolute paths and non-matching relatives unchanged', async () => {
    const { resolveOpenFilePath } = await freshUtils();
    expect(resolveOpenFilePath('C:\\abs\\file.ts', folders)).toBe('C:\\abs\\file.ts');
    expect(resolveOpenFilePath('./other/x.ts', folders)).toBe('./other/x.ts');
    expect(resolveOpenFilePath('', folders)).toBe('');
  });

  it('resolves ./folderName/... into that folder, including bare folder and backslashes', async () => {
    const { resolveOpenFilePath } = await freshUtils();
    const norm = (p: string) => p.replace(/\\/g, '/');
    expect(norm(resolveOpenFilePath('./backend/src/a.ts', folders))).toBe('/ws/backend/src/a.ts');
    expect(norm(resolveOpenFilePath('./frontend', folders))).toBe('/ws/frontend');
    expect(norm(resolveOpenFilePath('./backend\\src\\a.ts', folders))).toBe('/ws/backend/src/a.ts');
  });
});
