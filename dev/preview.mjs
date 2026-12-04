#!/usr/bin/env node
// Click through the whole guided `constella setup` (all 7 screens) in your own terminal, against a fake
// Constella, in a throwaway folder. Nothing real is touched: no account, no key, no ~/.claude, ~/.codex or
// ~/.cursor. The "Claude Code" and "Codex" it finds are fake programs in the throwaway folder.
//
//   npm run preview               sign-in screen included: a browser tab opens on the fake sign-in and comes straight back
//   npm run preview -- --signed-in  start already signed in (skips the browser)
//   npm run preview -- --old-server a server without the import route (screens 5b and 6 are skipped)
//
// Try on screen 5b: pick "Load files", then type  CLAUDE.md, notes.md  to load two files at once.

import fs from 'node:fs';
import path from 'node:path';

import { writeCredentials } from '../scripts/lib/credentials.mjs';
import { runGuidedSetup } from '../scripts/lib/guided.mjs';
import { CLI, FAKE_KEY, makeRepo, removeDir } from '../test/helpers.mjs';
import { fakeServer, job, sandbox } from '../test/screen.mjs';

const args = new Set(process.argv.slice(2));
if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error('Run this in a real terminal: the screens need a keyboard.');
  process.exit(2);
}

const counts = (saved) => ({ found: 12, saved, new: saved, updated: 0, kept: 0, removed: 0, skipped: 0 });
const done = job({
  status: 'done',
  step: 'done',
  parts_read: 2,
  complete: true,
  library_status: 'indexed',
  counts: counts(12),
  kinds: { rule: 7, decision: 4, lesson: 1, fact: 0 },
  titles: [
    'Table changes are Alembic migrations, never startup code',
    'A product never imports another product',
    'Deploy from the Mac script, not the Actions button',
  ],
});

const api = await fakeServer({
  importer: args.has('--old-server') ? null : () => ({ status: 202, body: { job_id: 'job_1', status: 'queued', parts_total: 2 } }),
  jobs: [job({ parts_read: 1, library_status: 'indexed' }), job({ parts_read: 2, step: 'saving', library_status: 'indexed', counts: counts(7) }), done],
});
const box = sandbox({ tools: ['claude', 'codex'], cursor: true });
const repo = makeRepo({ remote: 'git@github.com:acme/api.git', name: 'api' });
fs.writeFileSync(path.join(repo.dir, 'CLAUDE.md'), '# Rules\n- Table changes are Alembic migrations.\n- A product never imports another product.\n');
fs.writeFileSync(path.join(repo.dir, 'notes.md'), '# Notes\n- Deploy from the Mac script, not the Actions button.\n');

const env = box.env({ CONSTELLA_API_URL: api.url, TERM: process.env.TERM || 'xterm-256color', HOME: box.dir });
if (args.has('--signed-in')) writeCredentials({ api_key: FAKE_KEY, api_url: api.url, email: 'mia@example.com' }, env);
else delete env.CONSTELLA_NO_BROWSER; // the tab opens on the fake sign-in page, which sends it straight back

let code = 1;
try {
  code = await runGuidedSetup({ env, cliPath: CLI, cwd: repo.dir });
} finally {
  await api.close();
  removeDir(box.dir);
  removeDir(repo.parent || repo.dir);
}
process.exit(code ?? 0);
