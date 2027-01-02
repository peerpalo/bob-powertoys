import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: false,
    environment: 'node',
    include: ['test/**/*.test.ts'],
    alias: {
      // Redirect the bare "vscode" module to our hand-rolled mock
      vscode: new URL('./test/__mocks__/vscode.ts', import.meta.url).pathname,
      // The desktop settings module imports { app } from 'electron'
      electron: new URL('./test/__mocks__/electron.ts', import.meta.url).pathname,
    },
    typecheck: {
      tsconfig: './tsconfig.test.json',
    },
    coverage: {
      provider: 'v8',
      // Count never-imported files too (matches SonarQube's view of the tree)
      all: true,
      include: ['src/**'],
      exclude: ['src/desktop/electron.d.ts'],
      reporter: ['text', 'lcov'],
      reportsDirectory: 'coverage',
    },
  },
});
