// Bundle the e2e page. loro-crdt's browser build imports .wasm as an ES module,
// which esbuild cannot load; the `loro-crdt/base64` entry inlines the wasm.
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
const here = fileURLToPath(new URL('.', import.meta.url))
await build({
  entryPoints: [here + 'app/main.ts'],
  bundle: true, format: 'esm', target: 'es2022', sourcemap: true,
  outfile: here + 'app/out/main.js',
  alias: { 'loro-crdt': 'loro-crdt/base64' },
  logLevel: 'warning',
})
