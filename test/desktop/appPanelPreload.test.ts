import { describe, it, expect } from 'vitest';
import { __records } from '../__mocks__/electron.js';

// Importing the module runs the preload exactly once: contextBridge
// .exposeInMainWorld(...) fires at module load (that is the whole file).
// The electron alias resolves to the same mock instance, so the records
// below observe what the preload did.
import '../../src/desktop/appPanelPreload.js';

const api = () => __records.exposed[0].api;

describe('appPanelPreload', () => {
  it('exposes __bobPtDesktopBridge with postMessage/onMessage', () => {
    expect(__records.exposed).toHaveLength(1);
    expect(__records.exposed[0].apiKey).toBe('__bobPtDesktopBridge');
    expect(typeof api().postMessage).toBe('function');
    expect(typeof api().onMessage).toBe('function');
  });

  it('postMessage sends on the bridge channel', () => {
    api().postMessage({ hello: 1 });
    expect(__records.ipcSent).toEqual([{ channel: '__bobPtAppBridge', message: { hello: 1 } }]);
  });

  it('onMessage subscribes to the channel and forwards messages', () => {
    const received: any[] = [];
    api().onMessage((m: any) => received.push(m));

    const listeners = __records.ipcListeners.get('__bobPtAppBridge');
    expect(listeners).toHaveLength(1);
    listeners![0]({ kind: 'response', id: 1 });
    expect(received).toEqual([{ kind: 'response', id: 1 }]);
  });
});
