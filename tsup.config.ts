import { defineConfig } from 'tsup'
export default defineConfig({
  entry: ['src/cli.ts', 'src/hook-entry.ts'],
  format: ['esm'],
  platform: 'node',
  target: 'node24',
  removeNodeProtocol: false,
  clean: true,
  splitting: false,
  banner: { js: '#!/usr/bin/env node' },
  onSuccess: 'node scripts/copy-ui.mjs && chmod +x dist/*.js',
})
