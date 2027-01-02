/**
 * Role detection for the desktop bundle (src/desktop/desktop.ts) — pure and
 * unit-tested (test/desktopRole.test.ts). desktop.ts keeps only the wiring:
 * the three require() calls only resolve inside the esbuild bundle (there
 * are no compiled .js files next to the .ts sources), so they cannot run
 * under vitest.
 */

export type DesktopRole = 'anchor' | 'loader' | 'preload' | 'inert';

/**
 * Decide which role this bundle instance runs as:
 *   anchor  — the chat renderer's main world (no `module` global)
 *   loader  — the app's Electron main process (electron.app)
 *   preload — our panel views' preload (electron.contextBridge)
 *   inert   — plain Node or an unexpected host
 *
 * `resolveElectron` is only invoked when `hasModule` is true, so the browser
 * role never executes a require at all; a resolver that throws (no electron
 * in this host) yields 'inert'.
 */
export function detectRole(hasModule: boolean, resolveElectron: () => unknown): DesktopRole {
  if (!hasModule) { return 'anchor'; }
  let electron: any;
  try {
    electron = resolveElectron();
  } catch {
    return 'inert';
  }
  if (electron?.app) { return 'loader'; }
  if (electron?.contextBridge) { return 'preload'; }
  return 'inert';
}
