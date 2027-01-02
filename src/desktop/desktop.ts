/**
 * The desktop bundle entry — ONE artifact (out/desktop.js), THREE roles.
 * Built by esbuild.js as a single CJS bundle; which role runs is decided at
 * runtime by the environment the file finds itself in:
 *
 *   1. PLAIN BROWSER SCRIPT — the chat anchor controller
 *      (src/desktop/chatAnchor.ts). The main process reads this file and
 *      injects its source into the chat renderer via webContents.executeJavaScript
 *      (not subject to the page CSP). The page's main world has NO module
 *      global — that is the dispatch signal (require would work too, but
 *      narrowing `typeof require` to the negative branch makes the call
 *      untypeable in TS).
 *
 *   2. ELECTRON MAIN PROCESS — the loader / composition root
 *      (src/desktop/loader.ts). Delivered by src/desktop/injector.ts via
 *      process.mainModule.require(<extension>/out/desktop.js). Signal:
 *      require('electron') resolves and exposes `app` (main-process only).
 *
 *   3. PANEL PRELOAD — the bridge transport for the MCP Apps panel views
 *      (src/desktop/appPanelPreload.ts). webPreferences.preload points at this same
 *      file. Signal: require('electron') resolves and exposes `contextBridge`
 *      (renderer preload only).
 *
 * How this survives bundling: the entry is written in CJS style with the
 * three roles behind require() calls INSIDE the dispatch branches — esbuild
 * turns each into a lazy module wrapper invoked exactly there, so the node
 * and electron builtins referenced by the loader (node:inspector, node:fs, …)
 * are never executed in the browser role, and the bundle emits no top-level
 * module.exports (the entry has none). Any other context (plain Node,
 * unexpected host) is inert — require('electron') throws, detectRole maps
 * that to 'inert', and no branch runs. The role decision itself lives in
 * src/desktop/role.ts (pure, unit-tested); the require('electron') call is
 * delayed behind an arrow so the browser role never executes it.
 */

import { detectRole } from './role.js';

switch (detectRole(typeof module !== 'undefined', () => require('electron'))) {
  case 'anchor':   require('./chatAnchor.js'); break;
  case 'loader':   require('./loader.js'); break;
  case 'preload':  require('./appPanelPreload.js'); break;
}
