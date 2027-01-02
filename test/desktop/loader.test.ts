import { describe, it, expect, vi, afterEach } from 'vitest';

/**
 * loader.ts is the main-process composition root: it installs the desktop
 * features, sets the injection marker, and closes the inspector after 2s.
 * The mcpApps feature stays disabled (the electron mock's app.getPath()
 * points at a nonexistent dir → mcpApps.enabled defaults to false), so the
 * import exercises the disabled path. node:inspector is mocked so the
 * delayed close can be driven with fake timers.
 */

vi.mock('node:inspector', () => ({
  url: vi.fn(() => 'ws://127.0.0.1:9229/fake'),
  close: vi.fn(),
}));

describe('desktop loader', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('sets the injection marker (idempotence flag for the injector)', async () => {
    vi.resetModules();
    await import('../../src/desktop/loader.js');
    expect((globalThis as any).__bobPtDesktopLoader).toMatchObject({ injectedAt: expect.any(String) });
  });

  it('closes the inspector behind itself after the evaluate round-trip', async () => {
    vi.useFakeTimers();
    vi.resetModules();
    await import('../../src/desktop/loader.js');
    const { close, url } = await import('node:inspector');
    expect(close).not.toHaveBeenCalled();

    vi.advanceTimersByTime(2000);
    expect(url).toHaveBeenCalled();
    expect(close).toHaveBeenCalled();
  });
});
