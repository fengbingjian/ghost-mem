import { defineConfig } from 'tsup'
export default defineConfig({
  entry: ['src/cli.ts', 'src/hook-entry.ts'],
  format: ['esm'],
  platform: 'node',
  target: 'node24',
  removeNodeProtocol: false,
  splitting: false,
  banner: { js: '#!/usr/bin/env node' },
  onSuccess: 'chmod +x dist/*.js',
})
