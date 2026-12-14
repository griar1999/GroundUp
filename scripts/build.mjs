// scripts/build.mjs
// Makes the files the live site serves: copies public/ to dist/ and minifies the app's own JavaScript and CSS on the
// way (esbuild: whitespace, comments and local names out; behaviour unchanged). public/ stays the readable, commented
// source that people edit and that the local dev server (scripts/dev.mjs) and the browser tests use.
//
// Run by Cloudflare before each deploy (wrangler.jsonc "build" -> npm run build), and by hand with `npm run build`.
// wrangler.jsonc serves dist/ ("assets.directory"). dist/ is not kept in Git (.gitignore).
//
// What is not minified, on purpose:
//   * public/vendor/ (pdf.js) is already minified by its makers and is copied as it is;
//   * HTML, images, the manifest and _headers are copied as they are.
// A file that fails to minify stops the build, so a broken file is never published (the site keeps the last good
// version).

import { cp, rm, readdir, readFile, writeFile, stat } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { transform } from 'esbuild';

const SRC = 'public';
const OUT = 'dist';

await rm(OUT, { recursive: true, force: true });
await cp(SRC, OUT, { recursive: true });

/** Every file under dir, as paths relative to it. */
async function files(dir, base = '') {
  const out = [];
  for (const name of await readdir(join(dir, base))) {
    const rel = join(base, name);
    if ((await stat(join(dir, rel))).isDirectory()) out.push(...(await files(dir, rel)));
    else out.push(rel);
  }
  return out;
}

let before = 0;
let after = 0;
for (const rel of await files(OUT)) {
  if (rel.startsWith('vendor')) continue;
  const ext = extname(rel);
  if (ext !== '.js' && ext !== '.css') continue;
  const path = join(OUT, rel);
  const code = await readFile(path, 'utf8');
  // The app's scripts are ES modules (index.html loads app.js as type="module"; plan-viewer.js and statement-pdf.js
  // are imported by it), so their own names can be shortened; exported names are kept.
  const result = await transform(code, { loader: ext === '.css' ? 'css' : 'js', format: ext === '.js' ? 'esm' : undefined, minify: true, target: 'es2022', legalComments: 'none' });
  await writeFile(path, result.code);
  before += code.length;
  after += result.code.length;
  console.log(`${rel}: ${Math.round(code.length / 1024)} KB -> ${Math.round(result.code.length / 1024)} KB`);
}
console.log(`minified ${Math.round(before / 1024)} KB -> ${Math.round(after / 1024)} KB`);
