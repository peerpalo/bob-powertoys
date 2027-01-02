import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { logger } from '../src/logger.js';

const tmpLog = path.join(os.tmpdir(), `bob-powertoys-test-${process.pid}.log`);

afterEach(() => {
  delete process.env.BOB_POWERTOYS_LOG;
  delete process.env.BOB_POWERTOYS_LOG_LEVEL;
  delete (process as { type?: string }).type;
  try { fs.unlinkSync(tmpLog); } catch { /* not created */ }
});

describe('logger', () => {
  it('mirrors log/warn/error to console with the shared prefix', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      logger.log('hello', { count: 1 });
      logger.warn('careful');
      logger.error('boom', 42);
      expect(log).toHaveBeenCalledWith('[PowerToys for Bob] hello', { count: 1 });
      expect(warn).toHaveBeenCalledWith('[PowerToys for Bob] careful');
      expect(error).toHaveBeenCalledWith('[PowerToys for Bob] boom', 42);
    } finally {
      log.mockRestore(); warn.mockRestore(); error.mockRestore();
    }
  });

  it('drops debug records by default (below the info minimum)', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      logger.debug('secret');
      logger.log('visible');
      expect(log).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledWith('[PowerToys for Bob] visible');
    } finally {
      log.mockRestore();
    }
  });

  it('emits debug records when BOB_POWERTOYS_LOG_LEVEL=debug', async () => {
    process.env.BOB_POWERTOYS_LOG_LEVEL = 'debug';
    vi.resetModules();                                // re-evaluate logger.ts with the new level
    const { logger: debugLogger } = await import('../src/logger.js');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      debugLogger.debug('verbose', { a: 1 });
      expect(log).toHaveBeenCalledWith('[PowerToys for Bob] verbose', { a: 1 });
    } finally {
      log.mockRestore();
    }
  });

  it('silences info when the minimum is raised to warn', async () => {
    process.env.BOB_POWERTOYS_LOG_LEVEL = 'warn';
    vi.resetModules();
    const { logger: warnLogger } = await import('../src/logger.js');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      warnLogger.log('quiet');
      warnLogger.warn('loud');
      expect(log).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith('[PowerToys for Bob] loud');
    } finally {
      log.mockRestore(); warn.mockRestore();
    }
  });

  it('does not write the file outside the Electron main process (extension host)', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      process.env.BOB_POWERTOYS_LOG = tmpLog;
      logger.log('console only');
      expect(fs.existsSync(tmpLog)).toBe(false);
    } finally {
      log.mockRestore();
    }
  });

  it('appends severity-tagged lines to desktop.log in the Electron main process', async () => {
    (process as { type?: string }).type = 'browser';  // pretend to be the app main process
    vi.resetModules();                                // re-evaluate logger.ts with the new origin
    const { logger: desktopLogger } = await import('../src/logger.js');
    process.env.BOB_POWERTOYS_LOG = tmpLog;
    const spies = ['log', 'warn', 'error'].map(m => vi.spyOn(console, m).mockImplementation(() => {}));
    try {
      desktopLogger.log('hello', { count: 1 });
      desktopLogger.warn('careful');
      desktopLogger.error('boom', 42);
      const text = fs.readFileSync(tmpLog, 'utf8');
      expect(text).toMatch(/INFO {2}hello \{"count":1\}\n/);
      expect(text).toMatch(/WARN {2}careful\n/);
      expect(text).toMatch(/ERROR boom 42\n/);
      // every line carries an ISO timestamp
      expect(text.split('\n').filter(Boolean).every(l => /^\d{4}-\d{2}-\d{2}T/.test(l))).toBe(true);
    } finally {
      spies.forEach(s => s.mockRestore());
    }
  });

  it('writes DEBUG-tagged lines to desktop.log when debug is on', async () => {
    process.env.BOB_POWERTOYS_LOG_LEVEL = 'debug';
    (process as { type?: string }).type = 'browser';
    vi.resetModules();
    const { logger: desktopLogger } = await import('../src/logger.js');
    process.env.BOB_POWERTOYS_LOG = tmpLog;
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      desktopLogger.debug('verbose detail', 7);
      const text = fs.readFileSync(tmpLog, 'utf8');
      expect(text).toMatch(/DEBUG verbose detail 7\n/);
    } finally {
      log.mockRestore();
    }
  });
});
