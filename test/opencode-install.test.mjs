// The OpenCode plugin that `constella setup` installs must load from where it was installed.
// setup copies it out of the checkout (or the npx cache) into ~/.constella/opencode-plugin, so a file
// it imports from elsewhere in the repo has to be copied along, or OpenCode cannot start the plugin.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { setUpOpenCode } from '../scripts/lib/tools.mjs';
import { cleanEnv, removeDir, tempDir } from './helpers.mjs';

/** Import `file` in a fresh Node process. Returns { ok, exports, error }. */
function importFresh(file, env) {
  const code = `
    import(${JSON.stringify(pathToFileURL(file).href)}).then(
      (m) => console.log(JSON.stringify({ ok: true, exports: Object.keys(m).sort() })),
      (e) => console.log(JSON.stringify({ ok: false, error: String(e && e.code) + ' ' + String(e && e.message).split('\\n')[0] })),
    );`;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env, encoding: 'utf8' });
  return JSON.parse(res.stdout.trim() || '{"ok":false,"error":"no output"}');
}

/** Relative import specifiers ('./x.mjs', '../y/z.mjs') in a module's source. */
function relativeImports(source) {
  return [...source.matchAll(/\bfrom\s+['"](\.{1,2}\/[^'"]+)['"]/g)].map((m) => m[1]);
}

test('the OpenCode plugin installed by setup', async (t) => {
  const dir = tempDir();
  t.after(() => removeDir(dir));
  const constellaHome = path.join(dir, 'constella');
  const opencodeHome = path.join(dir, 'opencode');
  fs.mkdirSync(opencodeHome, { recursive: true });
  const env = cleanEnv({ CONSTELLA_HOME: constellaHome, CONSTELLA_OPENCODE_HOME: opencodeHome });

  const result = await setUpOpenCode({ env });
  assert.equal(result.state, 'ok');
  const config = JSON.parse(fs.readFileSync(path.join(opencodeHome, 'opencode.json'), 'utf8'));
  const installed = config.plugins.find((p) => p && p.id === 'constella-memory').source;
  assert.equal(installed, path.join(constellaHome, 'opencode-plugin'));

  await t.test('loads from the installed folder', () => {
    const loaded = importFresh(path.join(installed, 'index.mjs'), env);
    assert.equal(loaded.ok, true, loaded.error);
    assert.ok(loaded.exports.includes('default'));
    assert.ok(loaded.exports.includes('createConstellaPlugin'));
  });

  await t.test('has every file its modules import by a relative path', () => {
    const missing = [];
    for (const name of fs.readdirSync(installed).filter((n) => n.endsWith('.mjs'))) {
      const file = path.join(installed, name);
      for (const spec of relativeImports(fs.readFileSync(file, 'utf8'))) {
        if (!fs.existsSync(path.resolve(installed, spec))) missing.push(`${name} -> ${spec}`);
      }
    }
    assert.deepEqual(missing, []);
  });

  await t.test('running setup again keeps it loadable', async () => {
    assert.equal((await setUpOpenCode({ env })).state, 'ok');
    assert.equal(importFresh(path.join(installed, 'index.mjs'), env).ok, true);
  });
});
