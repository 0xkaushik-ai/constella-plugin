// `npm run vendor`: rebuild scripts/vendor/clack.mjs, the one checked-in copy of the @clack/prompts screen kit
// (MIT). The plugin itself installs no npm packages; only `constella setup` and `constella import` load this
// file, never the hooks. Needs network: it installs the kit and esbuild into a temp folder, bundles, and exits.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const KIT = '@clack/prompts';
const KIT_VERSION = '1.9.0';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'scripts', 'vendor');

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'constella-vendor-'));
try {
  fs.writeFileSync(path.join(work, 'package.json'), '{"private":true,"type":"module"}\n');
  execFileSync('npm', ['install', '--no-audit', '--no-fund', `${KIT}@${KIT_VERSION}`, 'esbuild@0.25'], { cwd: work, stdio: 'inherit' });
  fs.writeFileSync(path.join(work, 'entry.mjs'), `export * from '${KIT}';\nexport { MultiSelectPrompt } from '@clack/core';\n`);
  const banner = `// ${KIT} ${KIT_VERSION} and what it needs, bundled into one file by \`npm run vendor\`. Do not edit by hand.\n// MIT licensed: see clack.LICENSE next to this file. Needs Node 20.12 or newer.`;
  execFileSync(
    path.join(work, 'node_modules', '.bin', 'esbuild'),
    ['entry.mjs', '--bundle', '--platform=node', '--format=esm', '--target=node20', '--legal-comments=none', `--banner:js=${banner}`, `--outfile=${path.join(OUT_DIR, 'clack.mjs')}`],
    { cwd: work, stdio: 'inherit' },
  );
  const licenses = [];
  for (const name of [KIT, '@clack/core', 'sisteransi', 'fast-string-width', 'fast-string-truncated-width', 'fast-wrap-ansi']) {
    const dir = path.join(work, 'node_modules', name);
    const file = ['LICENSE', 'LICENSE.md', 'license', 'license.md'].map((f) => path.join(dir, f)).find((f) => fs.existsSync(f));
    if (file) licenses.push(`===== ${name} =====\n${fs.readFileSync(file, 'utf8').trim()}\n`);
  }
  fs.writeFileSync(path.join(OUT_DIR, 'clack.LICENSE'), `${licenses.join('\n')}`);
  process.stdout.write(`wrote ${path.join(OUT_DIR, 'clack.mjs')}\n`);
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
