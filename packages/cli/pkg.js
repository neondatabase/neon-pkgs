import { readFileSync, writeFileSync, cpSync } from 'node:fs';
import { join } from 'node:path';

import { rollup } from 'rollup';
import { exec } from '@yao-pkg/pkg';
import { nodeResolve } from '@rollup/plugin-node-resolve';
import commonjs from '@rollup/plugin-commonjs';
import json from '@rollup/plugin-json';

// jiti's default entry loads its Babel transform with a relative require that
// breaks once Rollup inlines jiti; `jiti/static` imports it statically instead.
const jitiStatic = {
  name: 'jiti-static',
  async resolveId(source, importer) {
    if (source !== 'jiti') return null;
    const resolved = await this.resolve('jiti/static', importer, {
      skipSelf: true,
    });
    if (!resolved) {
      throw new Error(`Cannot resolve jiti/static from ${importer}`);
    }
    return resolved;
  },
};

const bundle = await rollup({
  input: 'dist/cli.js',
  plugins: [
    jitiStatic,
    nodeResolve({
      exportConditions: ['node'],
    }),
    commonjs(),
    json(),
  ],
});

await bundle.write({
  dir: 'bundle',
  format: 'cjs',
});

await bundle.close();

const pkgJson = JSON.parse(readFileSync('package.json', 'utf8'));
delete pkgJson.type;
// The published package runs from the package root, so its `bin` points at
// `dist/cli.js`. pkg compiles the Rollup output that lands at `bundle/cli.js`,
// so rewrite `bin` to that entry (and drop `main`) for the standalone build.
const binName = typeof pkgJson.bin === 'string' ? 'neon' : Object.keys(pkgJson.bin)[0];
pkgJson.bin = { [binName]: 'cli.js' };
delete pkgJson.main;
// The bundle has no dist/ directory, so the published subpath map would only
// point at files that don't exist in the standalone build.
delete pkgJson.exports;

pkgJson.pkg.assets.forEach((asset) => {
  cpSync(join('dist', asset), join('bundle', asset));
});

writeFileSync('bundle/package.json', JSON.stringify(pkgJson, null, 2));

const extraArgs = process.argv.slice(2);
if (extraArgs[0] === '--') extraArgs.shift();

await exec([
  'bundle',
  '--out-path',
  'bundle',
  '--compress',
  'brotli',
  '--options',
  'no-warnings',
  // pkg runs bytecode without a dynamic import() handler, and loading neon.ts
  // or neon.mjs import()s modules from the user's project. Without
  // --public-packages, pkg keeps only bytecode for dependencies whose license
  // it doesn't recognize, which --no-bytecode refuses to build.
  '--no-bytecode',
  '--public-packages',
  '*',
  ...extraArgs,
]);
