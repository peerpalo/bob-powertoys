/**
 * Minimal 'electron' mock for tests — the desktop settings module imports
 * { app } from 'electron' (bundled into loader.cjs, where it is external).
 * getPath points at a nonexistent directory so readUserSettings() safely
 * returns undefined unless a test provides a real file.
 */
export const app = {
  getPath(_name: string): string {
    return '/nonexistent/bob-powertoys-test-user-data';
  },
};
