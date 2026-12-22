import { build } from 'esbuild';

await build({
  entryPoints: ['src/makers/handler.ts'],
  loader: { '.wasm': 'binary' },
  outfile: 'build/makers-handler.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  // sql.js (KV storage) reads __dirname when it starts in Node.js. ESM bundles have no __dirname.
  define: { __dirname: 'makersBundleDirname' },
  banner: {
    js: "import { createRequire as makersCreateRequire } from 'node:module'; import { fileURLToPath as makersFileURLToPath } from 'node:url'; const require = makersCreateRequire(import.meta.url); const makersBundleDirname = makersFileURLToPath(new URL('.', import.meta.url));",
  },
});
