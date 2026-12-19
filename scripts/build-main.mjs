import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const outDir = path.join(root, 'dist-electron');
fs.mkdirSync(path.join(outDir, 'main'), { recursive: true });

const sharedConfig = {
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  sourcemap: true,
  external: [
    'electron',
    'playwright-core',
    'sql.js',
    'mammoth',
    'pdf-parse',
    'cheerio',
  ],
};

await build({
  ...sharedConfig,
  entryPoints: [path.join(root, 'src/main/index.ts')],
  outfile: path.join(outDir, 'main/index.js'),
});

await build({
  ...sharedConfig,
  entryPoints: [path.join(root, 'src/main/preload.ts')],
  outfile: path.join(outDir, 'main/preload.js'),
});

console.log('Main & preload bundles built successfully.');
