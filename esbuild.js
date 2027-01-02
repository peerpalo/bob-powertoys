const esbuild = require('esbuild');

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

/** @type {import('esbuild').Plugin} */
const tscWatchPlugin = {
  name: 'tsc-watch-compat',
  setup(build) {
    build.onStart(() => {
      // Matches $tsc-watch beginsPattern — tells VS Code a new build started
      console.log('Starting compilation in watch mode...');
    });
    build.onEnd(result => {
      if (result.errors.length > 0) {
        result.errors.forEach(e => console.error(e.text));
      }
      // Matches $tsc-watch endsPattern — tells VS Code the build finished
      console.log('Found 0 errors. Watching for file changes.');
    });
  },
};

/** @type {import('esbuild').BuildOptions} */
const extensionOptions = {
  entryPoints: ['src/extension.ts'],
  bundle: true,
  outfile: 'out/extension.js',
  external: ['vscode'],
  format: 'cjs',
  platform: 'node',
  target: 'node18',
  sourcemap: !production,
  minify: production,
  logLevel: 'silent',
  plugins: watch ? [tscWatchPlugin] : [],
};

/**
 * Browser bundle for the MCP Apps panel webview (src/mcp/appBridge.ts).
 * Bundles the official @modelcontextprotocol/ext-apps AppBridge; loaded by
 * the panel document via webview.asWebviewUri(). Must NOT import 'vscode'.
 * @type {import('esbuild').BuildOptions} */
const mcpAppBridgeOptions = {
  entryPoints: ['src/mcp/appBridge.ts'],
  bundle: true,
  outfile: 'out/mcp/appBridge.js',
  format: 'iife',
  platform: 'browser',
  target: 'es2022',
  sourcemap: false,
  minify: true,  // always: no source map means no debug value in readable output
  logLevel: 'silent',
  plugins: watch ? [tscWatchPlugin] : [],
};

/**
 * The desktop bundle — ONE file (out/desktop.js), THREE roles; see
 * src/desktop/desktop.ts for the dispatch contract:
 *   - Electron main process: the loader / composition root (delivered via
 *     process.mainModule.require by src/desktop/injector.ts),
 *   - preload of the MCP Apps panel views (webPreferences.preload points at
 *     the same file — the transport for the shared out/mcp/appBridge.js),
 *   - plain browser script injected into the chat renderer via
 *     webContents.executeJavaScript (the anchor controller).
 * The entry dispatches at runtime on the environment (no require → anchor;
 * electron.app → loader; electron.contextBridge → preload); the require()
 * calls in the entry stay lazy, so node/electron builtins referenced by the
 * loader never execute in the browser role. CJS is required by the
 * process.mainModule.require delivery. Must not bundle 'electron' (a
 * builtin of the Electron runtime) and must not import 'vscode'.
 * @type {import('esbuild').BuildOptions} */
const desktopOptions = {
  entryPoints: ['src/desktop/desktop.ts'],
  bundle: true,
  outfile: 'out/desktop.js',
  external: ['electron'],
  format: 'cjs',
  platform: 'node',
  target: 'node18',
  sourcemap: false,
  minify: false,  // runs inside the vendor process — keep it debuggable
  logLevel: 'silent',
  plugins: watch ? [tscWatchPlugin] : [],
};

async function main() {
  if (watch) {
    const ctx = await esbuild.context(extensionOptions);
    await ctx.watch();
    // The desktop bundle watches too; the bridge bundle changes rarely —
    // build it once per watch session.
    const desktopCtx = await esbuild.context(desktopOptions);
    await desktopCtx.watch();
    await esbuild.build({ ...mcpAppBridgeOptions, logLevel: 'info' });
  } else {
    await esbuild.build({ ...extensionOptions, logLevel: 'info' });
    await esbuild.build({ ...desktopOptions, logLevel: 'info' });
    await esbuild.build({ ...mcpAppBridgeOptions, logLevel: 'info' });
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
