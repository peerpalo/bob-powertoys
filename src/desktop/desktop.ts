/**
 * The desktop bundle entry — ONE artifact (out/desktop.js), THREE roles.
 * Built by esbuild.js as a single CJS bundle; which role runs is decided at
 * runtime by the environment the file finds itself in:
 *
 *   1. PLAIN BROWSER SCRIPT — the chat anchor controller
 *      (src/desktop/chatAnchor.ts). The main process reads this file and
 *      injects its source into the chat renderer via
 *      webContents.executeJavaScript (not subject to the page CSP). The
 *      page's main world has NO module global — that is the dispatch
 *      signal (require would work too, but narrowing `typeof require` to
 *      the negative branch makes the call untypeable).
 *
 *   2. ELECTRON MAIN PROCESS — the loader / composition root
 *      (src/desktop/loader.ts). Delivered by src/desktop/injector.ts via
 *      process.mainModule.require(<extension>/out/desktop.js). Signal:
 *      require('electron') resolves and exposes `app` (main-process only).
 *
 *   3. PANEL PRELOAD — the bridge transport for the MCP Apps panel views
 *      (src/desktop/appPanelPreload.ts). webPreferences.preload points at this same
 *      file. Signal: require('electron') resolves and exposes
 *      `contextBridge` (renderer preload only).
 *
 * How this survives bundling: the entry is written in CJS style with the
 * three roles behind require() calls INSIDE the branches — esbuild turns
 * each into a lazy module wrapper invoked exactly there, so the node and
 * electron builtins referenced by the loader (node:inspector, node:fs, …)
 * are never executed in the browser role, and the bundle emits no top-level
 * `module.exports` (the entry has none). Any other context (plain Node,
 * unexpected host) is inert: electron does not resolve, no branch runs.
 */

// `module` is undefined in a browser page's main world and defined in every
// CommonJS context (main process require, Electron preload).
if (typeof module === 'undefined') {
  // Role 1: browser script (executeJavaScript). esbuild replaces this
  // require with a lazy wrapper call, so no real require is needed at
  // runtime.
  require('./chatAnchor.js');
} else {
  let electron: any;
  try {
    electron = require('electron');
  } catch {
    electron = undefined;  // plain Node or a non-Electron host — inert
  }
  if (electron?.app) {
    // Role 2: the app's Electron main process — the composition root.
    require('./loader.js');
  } else if (electron?.contextBridge) {
    // Role 3: preload of our panel views — the bridge transport.
    require('./appPanelPreload.js');
  }
}
