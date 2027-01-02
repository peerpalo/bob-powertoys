import { describe, it, expect, vi } from 'vitest';
import { detectRole } from '../../src/desktop/role.js';

describe('detectRole', () => {
  it('returns anchor when there is no module global (browser main world)', () => {
    const resolve = vi.fn(() => { throw new Error('must not be called'); });
    expect(detectRole(false, resolve)).toBe('anchor');
    expect(resolve).not.toHaveBeenCalled();
  });

  it('returns inert when require(electron) throws (plain Node host)', () => {
    expect(detectRole(true, () => { throw new Error('MODULE_NOT_FOUND'); })).toBe('inert');
  });

  it('returns inert when electron resolves without app or contextBridge', () => {
    expect(detectRole(true, () => ({}))).toBe('inert');
    expect(detectRole(true, () => undefined)).toBe('inert');
  });

  it('returns loader for the Electron main process (app), preload for renderers (contextBridge)', () => {
    expect(detectRole(true, () => ({ app: {} }))).toBe('loader');
    expect(detectRole(true, () => ({ contextBridge: {} }))).toBe('preload');
    // app wins over contextBridge
    expect(detectRole(true, () => ({ app: {}, contextBridge: {} }))).toBe('loader');
  });
});

describe('desktop bundle entry stays inert outside a bundle context', () => {
  it('imports without side effects when require(electron) throws (vitest: native require, no electron package)', async () => {
    vi.resetModules();
    delete (globalThis as any).__bobPtDesktopLoader;
    await expect(import('../../src/desktop/desktop.js')).resolves.toBeDefined();
    expect((globalThis as any).__bobPtDesktopLoader).toBeUndefined();
  });
});
