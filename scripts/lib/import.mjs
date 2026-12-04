// Bring files into Constella: `constella import <file> [file...]` and the "Start with existing"
// step of `constella setup`.
//
// The file is sent to the Constella server (it leaves this computer; the screen says so first). The server puts
// it in the person's Library and reads it into coding memories:
//   POST /platform/v1/me/import            { file_name, text, repo, path }  ->  202 { job_id } | 200 up to date
//   GET  /platform/v1/me/import/{job_id}   the job's step and counts, asked about once a second
// This file holds the parts with no screen: picking and checking the file, the two calls, and the words for
// each outcome. The guided screens are in guided.mjs; the plain lines are `plainImportLines` here.

import fs from 'node:fs';
import path from 'node:path';

import { callMe } from './api.mjs';
import { detectRepo, readRepoConfig } from './repo.mjs';
import { count } from './tui.mjs';

export const MAX_FILE_BYTES = 5 * 1024 * 1024; // a safety limit only; the whole file is read
const TEXT_ENDINGS = new Set(['.md', '.markdown', '.mdx', '.txt', '.text']);
// File names that usually hold secrets. Refused before anything is read or sent.
const SECRET_NAME = /^(\.env(\..*)?|.*\.env|.*\.(pem|key|p12|pfx|keystore|jks)|id_(rsa|dsa|ecdsa|ed25519)(\..*)?|\.?credentials(\..*)?|\.?secrets?(\..*)?|\.npmrc|\.netrc|\.pgpass)$/i;
const SECRET_TEXT = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const KINDS = [
  ['rule', 'rule', 'rules'],
  ['decision', 'decision', 'decisions'],
  ['lesson', 'lesson', 'lessons'],
  ['fact', 'fact', 'facts'],
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The best file to offer in the "Which file?" box: CLAUDE.md, AGENTS.md, or a decisions file under docs/.
 * Looks in the repo's top folder (else `cwd`). Returns a path to show ("./CLAUDE.md"), or '' when none is there.
 */
export function suggestFile(cwd, top = '') {
  const root = top || cwd;
  const show = (file) => {
    const rel = path.relative(cwd, file);
    return rel.startsWith('..') || path.isAbsolute(rel) ? file : `./${rel}`;
  };
  for (const name of ['CLAUDE.md', 'AGENTS.md']) {
    const file = path.join(root, name);
    if (isFile(file)) return show(file);
  }
  for (const dir of ['docs', 'doc']) {
    let names = [];
    try {
      names = fs.readdirSync(path.join(root, dir)).sort();
    } catch {
      continue;
    }
    const hit = names.find((name) => /decision/i.test(name) && TEXT_ENDINGS.has(path.extname(name).toLowerCase()) && isFile(path.join(root, dir, name)));
    if (hit) return show(path.join(root, dir, hit));
  }
  return '';
}

function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** "~/notes.md" -> the full path. Relative paths are read from `cwd`. */
export function resolvePath(input, cwd, env = process.env) {
  let value = String(input || '').trim().replace(/^(['"])(.*)\1$/, '$2');
  if (value === '~' || value.startsWith('~/')) value = path.join(env.HOME || '', value.slice(1));
  return path.resolve(cwd, value);
}

/** Split a comma-separated list of paths (keeping commas inside matching quotes). */
export function splitFilePaths(input) {
  const raw = String(input || '');
  const parts = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) quote = '';
      cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ',') {
      if (cur.trim()) parts.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

/**
 * Check one or more file paths (comma-separated string or array) before anything is sent.
 * Returns { ok: true, files: [checked, ...] } or { ok: false, error }.
 */
export function checkFiles(input, cwd = process.cwd(), env = process.env) {
  const rawList = Array.isArray(input) ? input.flatMap((v) => splitFilePaths(v)) : splitFilePaths(input);
  if (!rawList.length) return { ok: false, error: 'Type one or more file paths (separate with commas).' };
  const files = [];
  const seen = new Set();
  for (const item of rawList) {
    const one = checkFile(item, cwd, env);
    if (!one.ok) return one;
    if (seen.has(one.file)) continue;
    seen.add(one.file);
    files.push(one);
  }
  return { ok: true, files };
}

/**
 * Check a file before it is sent. Returns { ok: true, file, name, text, lines } or { ok: false, error } with
 * plain words the person can act on. Nothing leaves this computer here.
 */
export function checkFile(input, cwd = process.cwd(), env = process.env) {
  if (!String(input || '').trim()) return { ok: false, error: 'Type the path of a file.' };
  const file = resolvePath(input, cwd, env);
  const name = path.basename(file);
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return { ok: false, error: `No file at ${file}` };
  }
  if (stat.isDirectory()) return { ok: false, error: `${name} is a folder. Pick a file.` };
  if (!stat.isFile()) return { ok: false, error: `${name} is not a file.` };
  if (SECRET_NAME.test(name)) return { ok: false, error: `${name} looks like it holds secrets, so it is not sent. Pick a notes or decisions file.` };
  if (!TEXT_ENDINGS.has(path.extname(name).toLowerCase())) return { ok: false, error: `${name} is not a text file. Use a .md, .mdx or .txt file.` };
  if (stat.size > MAX_FILE_BYTES) return { ok: false, error: `${name} is over 5 MB. Pick a smaller file.` };
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return { ok: false, error: `${name} could not be read (${String((err && err.code) || err)}).` };
  }
  if (text.includes('\u0000')) return { ok: false, error: `${name} is not a text file.` };
  if (SECRET_TEXT.test(text)) return { ok: false, error: `${name} has a private key in it, so it is not sent.` };
  if (!text.trim()) return { ok: false, error: `${name} is empty.` };
  return { ok: true, file, name, text, lines: text.split('\n').length - (text.endsWith('\n') ? 1 : 0) };
}

/**
 * Where the file sits: { repo, path }. Inside a git repo, `repo` is its name (.constella.json wins) and `path`
 * is the file's path inside the repo. Outside one, `repo` is null and `path` is the full path.
 */
export async function placeOf(file) {
  const found = await detectRepo(path.dirname(file), 2000);
  if (!found.top) return { repo: null, path: file };
  const config = readRepoConfig(found.top);
  const repo = (config && config.repo) || found.repo || '';
  let real = file;
  try {
    real = fs.realpathSync(file);
  } catch {
    /* keep the path as given */
  }
  const rel = path.relative(found.top, real).split(path.sep).join('/');
  if (!repo || rel.startsWith('..')) return { repo: null, path: file };
  return { repo, path: rel };
}

/**
 * Does this Constella server have the import route yet? An older server answers 404 (or 405) to it.
 * Returns true, false, or null when the server could not be reached.
 */
export async function importAvailable({ base, key, client = 'agents' }) {
  const res = await callMe({ base, key, client, method: 'POST', path: '/import', body: {}, timeoutMs: 8000 });
  if (!res.status) return null;
  return res.status !== 404 && res.status !== 405;
}

/** Plain words for a refused import, from the server's code. */
export function refusalText(res) {
  const said = res.message || '';
  switch (res.code) {
    case 'read_only':
      return said || 'This sign-in can only read. Run "constella setup" to sign in with writing on.';
    case 'too_big':
      return said || 'That file is over 5 MB. Pick a smaller file.';
    case 'still_saving':
      return said || 'Your last copy is still being saved. Try again in a minute.';
    case 'daily_limit':
      return said || 'You have brought in 5 files today. Try again tomorrow.';
    case 'reading_limit':
      return said || 'You reached today\'s reading limit. Try again tomorrow.';
    case 'reading_paused':
      return said || 'Reading files is paused right now. Try again later.';
    case 'not_text':
      return said || 'That file has no text to read.';
    default:
      if (res.status === 404 || res.status === 405) return 'This Constella server cannot read files yet.';
      if (res.status === 401 || res.status === 403) return said || 'The server did not accept your key. Run "constella setup" again.';
      if (!res.status) return `The server could not be reached (${res.error || 'network error'}).`;
      return said || `The server answered ${res.status}.`;
  }
}

/**
 * Send the file and follow its job to the end. Never throws.
 * `onProgress(job)` is called with each new answer (for the live screen).
 * Returns one of:
 *   { state: 'done', job }                 finished (job.stopped says if it was cut short)
 *   { state: 'up_to_date', data }          nothing changed since the last full read
 *   { state: 'refused', message, code }    the server said no (plain words in `message`)
 *   { state: 'failed', message, job? }     the job failed, or went quiet for `quietMs`
 */
export async function importFile({ base, key, client = 'agents', checked, place, onProgress = () => {}, everyMs = 1000, quietMs = 60000 }) {
  const body = { file_name: checked.name, text: checked.text, repo: place.repo, path: place.path };
  let started = await callMe({ base, key, client, method: 'POST', path: '/import', body, timeoutMs: 60000 });
  let jobId = '';
  if (started.ok && started.data.status === 'up_to_date') return { state: 'up_to_date', data: started.data };
  if (started.ok && typeof started.data.job_id === 'string') jobId = started.data.job_id;
  else if (started.status === 409 && started.code === 'already_running' && started.detail && typeof started.detail.job_id === 'string') jobId = started.detail.job_id;
  if (!jobId) return { state: 'refused', code: started.code || '', message: refusalText(started) };

  let last = '';
  let lastChange = Date.now();
  let job = null;
  let misses = 0;
  for (;;) {
    const res = await callMe({ base, key, client, path: `/import/${encodeURIComponent(jobId)}`, timeoutMs: 15000 });
    if (res.ok) {
      misses = 0;
      job = res.data;
      const now = JSON.stringify([job.status, job.step, job.parts_read, job.counts, job.library_status]);
      if (now !== last) {
        last = now;
        lastChange = Date.now();
        onProgress(job);
      }
      if (job.status === 'failed') return { state: 'failed', job, message: job.error || 'The read failed. Run the same command again.' };
      // Done, and the Library copy has had a moment to settle (it is its own job on the server).
      if (job.status === 'done' && (job.library_status !== 'indexing' || Date.now() - lastChange > 4000)) return { state: 'done', job };
    } else if (res.status === 404) {
      return { state: 'failed', job, message: 'The server lost track of this read. Run the same command again.' };
    } else {
      misses += 1;
    }
    if (Date.now() - lastChange > quietMs || misses > 20) {
      return { state: 'failed', job, message: 'No progress for a minute. Run the same command again; what was saved is kept.' };
    }
    await sleep(everyMs);
  }
}

/** "7 rules · 4 decisions · 1 lesson" from a job's `kinds`. '' when there are none. */
export function kindsText(kinds = {}) {
  return KINDS.filter(([key]) => Number(kinds[key]) > 0)
    .map(([key, one, many]) => count(Number(kinds[key]), one, many))
    .join(' · ');
}

/** How many memories this file has in Constella now, from a finished job. */
export function savedTotal(job) {
  const fromKinds = Object.values(job.kinds || {}).reduce((n, v) => n + (Number(v) || 0), 0);
  return fromKinds || Number(job.counts?.saved) || 0;
}

/** The first saved title of a job, as a question topic for tip 1 ('' when nothing was saved). */
export function firstTopic(job) {
  const title = Array.isArray(job?.titles) ? job.titles.find((t) => typeof t === 'string' && t.trim()) : '';
  return title ? title.trim() : '';
}

/**
 * The facts a screen needs about an outcome, worked out once for the guided and the plain mode:
 * { ok, saved, memoryRow, lines[] }. `lines` are plain sentences (no marks) in the order to show them.
 */
export function describeOutcome(outcome, name) {
  if (outcome.state === 'refused' || outcome.state === 'failed') {
    return { ok: false, saved: 0, memoryRow: '', lines: [outcome.message] };
  }
  if (outcome.state === 'up_to_date') {
    const n = Number(outcome.data.memories) || 0;
    const lines = [`Already up to date — ${count(n, 'memory', 'memories')} from ${name}`];
    if (outcome.data.library_status === 'failed') lines.push('The Library copy failed last time, so it was sent again.');
    return { ok: true, saved: n, memoryRow: `${count(n, 'memory', 'memories')} from ${name}`, lines };
  }
  const job = outcome.job;
  const counts = job.counts || {};
  const total = savedTotal(job);
  const lines = [];
  if (total > 0) {
    const where = job.pinned_to ? `pinned to ${job.pinned_to}` : 'not in a git repo, so these apply everywhere';
    const changed = (Number(counts.updated) || 0) + (Number(counts.removed) || 0) + (Number(counts.kept) || 0) > 0;
    lines.push(`${changed ? `${count(total, 'memory', 'memories')} from ${name}` : `Created ${count(total, 'memory', 'memories')} from 1 file`}`);
    lines.push(`${kindsText(job.kinds) || count(total, 'memory', 'memories')}, ${where}`);
    if (!job.pinned_to) lines.push('Rules load in every session. Decisions come back when your agent asks about them.');
    if (changed) {
      const parts = [];
      if (Number(counts.new) > 0) parts.push(`+ ${counts.new} new`);
      if (Number(counts.removed) > 0) parts.push(`${counts.removed} removed (no longer in the file)`);
      if (parts.length) lines.push(parts.join(' · '));
    }
    if (Number(counts.kept) > 0) lines.push(`${counts.kept} kept as your agent changed it`);
  } else {
    lines.push(`${name} is in your Library. Nothing in it to save as memories.`);
  }
  if (job.stopped === 'daily_cap') {
    lines.push(`Read ${job.parts_read} of ${job.parts_total} parts today (daily reading limit). Run it again tomorrow for the rest.`);
  }
  if (job.stopped === 'memory_full') {
    lines.push(`Saved ${Number(counts.saved) || 0} of ${Number(counts.found) || 0}. Your memory is full${job.upgrade_url ? `: ${job.upgrade_url}` : '.'}`);
  }
  if (job.library_status === 'failed') lines.push('The Library copy failed. Your memories are saved. Run the same command again to retry it.');
  else if (job.library_status === 'indexing') lines.push('Sent to your Library — it shows up in a minute.');
  const memoryRow = total > 0 ? `${count(total, 'memory', 'memories')} from ${name}` : `${name} is in your Library (no rules found)`;
  return { ok: true, saved: total, memoryRow, lines };
}

/** Plain-mode lines for one import: "ok    import   ..." then detail lines. */
export function plainImportLines(outcome, name) {
  const facts = describeOutcome(outcome, name);
  const [first, ...rest] = facts.lines;
  return [`${(facts.ok ? 'ok' : 'FAIL').padEnd(5)} ${'import'.padEnd(8)} ${first}`, ...rest.map((line) => `${' '.repeat(15)}${line}`)];
}
