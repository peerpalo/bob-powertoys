/**
 * PowerToys desktop loader — runs INSIDE the app's Electron main process,
 * loaded there by the injector (src/desktop/injector.ts) via
 * process.mainModule.require. A ROLE of the single desktop bundle
 * (out/desktop.js, entry src/desktop/desktop.ts — the dispatcher picks this
 * module when require('electron').app exists); must NOT import 'vscode'.
 *
 * This file is the composition root ONLY — loader lifecycle concerns:
 *   1. activate the desktop features (inference override today; further
 *      desktop features plug in here as they are built)
 *   2. set the injection marker (idempotence for the injector)
 *   3. close the inspector behind us
 *
 * All feature logic lives elsewhere: src/desktop/inference.ts (and the
 * shared wrapper core in src/inference.ts), the settings reader in
 * src/desktop/settings.ts, logging in src/logger.ts.
 */

import { close as closeInspector, url as inspectorUrl } from 'node:inspector';
import { installDesktopMcpApps } from './mcpApps.js';
import { logger } from '../logger.js';

// ─── Desktop features ─────────────────────────────────────────────────────────

// MCP Apps host — panels for ui:// tools, on the shared core (see
// src/mcp/appShared.ts / appRelay.ts). Reads the SAME mcpApps.enabled
// setting as the IDE host; the client hook must precede the desktop's MCP
// startup, so enabling it later needs a window reload.
installDesktopMcpApps();

// ─── Loader lifecycle ─────────────────────────────────────────────────────────

const MARKER = '__bobPtDesktopLoader';
(globalThis as any)[MARKER] = { injectedAt: new Date().toISOString() };

// Shut the injection door behind us: close the inspector the extension opened
// to deliver this module, once the evaluate round-trip has flushed.
setTimeout(() => {
  try {
    if (inspectorUrl()) {
      closeInspector();
      logger.debug('inspector closed');
    }
  } catch { /* best effort */ }
}, 2000).unref?.();
