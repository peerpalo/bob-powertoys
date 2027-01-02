import { describe, it, expect } from 'vitest';
import {
  parseJsonc,
  readUserSettings,
  configurationFrom,
  getConfiguration,
} from '../../src/desktop/settings.js';

describe('parseJsonc', () => {
  it('parses plain JSON', () => {
    expect(parseJsonc('{"a":1}')).toEqual({ a: 1 });
  });
  it('parses line and block comments outside strings', () => {
    expect(parseJsonc('{\n  // comment\n  "a": 1, /* block\n  comment */ "b": 2\n}')).toEqual({ a: 1, b: 2 });
  });
  it('parses trailing commas (the real User/settings.json has them)', () => {
    expect(parseJsonc('{ "a": [1, 2,], "b": { "c": 3, }, }')).toEqual({ a: [1, 2], b: { c: 3 } });
  });
  it('does not treat // inside strings as a comment', () => {
    expect(parseJsonc('{"url":"http://127.0.0.1:8000/v1"}')).toEqual({ url: 'http://127.0.0.1:8000/v1' });
  });
  it('keeps escaped quotes intact', () => {
    expect(parseJsonc('{"s":"a \\"b\\" // not a comment"}')).toEqual({ s: 'a "b" // not a comment' });
  });
  it('returns undefined for non-object or broken input', () => {
    expect(parseJsonc('[1,2]')).toBeUndefined();
    expect(parseJsonc('not json at all')).toBeUndefined();
    expect(parseJsonc('')).toBeUndefined();
  });
});

describe('configurationFrom (vscode-shaped reader)', () => {
  it('reads dotted keys from the section, like vscode', () => {
    const config = configurationFrom({
      'bob-powertoys.inference.baseUrl': ' http://x/y ',
      'bob-powertoys.inference.model': 'm',
      'bob-powertoys.mcpApps.enabled': true,
    }, 'bob-powertoys');
    expect(config.get('inference.baseUrl', '')).toBe(' http://x/y ');
    expect(config.get('inference.model', '')).toBe('m');
    expect(config.get('mcpApps.enabled', false)).toBe(true);
  });
  it('falls back when the key is missing or has the wrong type', () => {
    const config = configurationFrom({ 'bob-powertoys.k': 'yes' }, 'bob-powertoys');
    expect(config.get('missing', 'fb')).toBe('fb');
    expect(config.get('k', false)).toBe(false);            // string value, boolean fallback
  });
  it('returns undefined without a fallback', () => {
    const config = configurationFrom({}, 'bob-powertoys');
    expect(config.get('missing')).toBeUndefined();
  });
  it('getConfiguration over a missing file yields fallbacks', () => {
    const config = getConfiguration('bob-powertoys');     // mocked electron → nonexistent path
    expect(config.get('inference.baseUrl', '')).toBe('');
    expect(config.get('mcpApps.enabled', false)).toBe(false);
  });
});

describe('readUserSettings', () => {
  it('returns undefined (not a throw) when the settings file does not exist', () => {
    expect(readUserSettings()).toBeUndefined();   // mocked electron → nonexistent path
  });
});
