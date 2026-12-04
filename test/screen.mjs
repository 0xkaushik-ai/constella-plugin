// Test helpers for the guided setup: a fake terminal (a keyboard to "type" on and a screen that is drawn the
// way a real one would be), a fake Constella server with the import routes, and a sandbox with fake AI tools.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';

import { FAKE_KEY, cleanEnv, tempDir } from './helpers.mjs';

export const KEYS = { enter: '\r', space: ' ', down: '\u001b[B', up: '\u001b[A', esc: '\u001b', ctrlC: '\u0003', ctrlU: '\u0015' };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A fake terminal. `input` and `output` go to the code under test. `screen()` is what a person would see now
 * (cursor moves and clears are applied, colors dropped). `waitFor(text)` waits until the screen shows `text`.
 */
export function fakeTerminal({ columns = 100 } = {}) {
  // Node's readline disables Ctrl+U / line-editing when TERM=dumb (e.g. non-interactive test runners).
  if (process.env.TERM === 'dumb') process.env.TERM = 'xterm-256color';
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => input;
  let raw = '';
  const output = new Writable({
    write(chunk, _enc, done) {
      raw += chunk.toString();
      done();
    },
  });
  output.isTTY = true;
  output.columns = columns;
  output.rows = 50;

  const screen = () => {
    const rows = [[]];
    let r = 0;
    let col = 0;
    const row = () => (rows[r] ||= []);
    for (let i = 0; i < raw.length; i += 1) {
      const ch = raw[i];
      if (ch === '\u001b' && raw[i + 1] === '[') {
        let j = i + 2;
        while (j < raw.length && !/[A-Za-z]/.test(raw[j])) j += 1;
        const arg = raw.slice(i + 2, j);
        const n = Number(arg.replace(/[^0-9;]/g, '').split(';')[0]) || 0;
        const cmd = raw[j];
        if (cmd === 'A') r = Math.max(0, r - (n || 1));
        else if (cmd === 'B') r += n || 1;
        else if (cmd === 'C') col += n || 1;
        else if (cmd === 'D') col = Math.max(0, col - (n || 1));
        else if (cmd === 'G') col = Math.max(0, (n || 1) - 1);
        else if (cmd === 'K') {
          if (n === 2) rows[r] = [];
          else if (n === 1) for (let k = 0; k <= col; k += 1) row()[k] = ' ';
          else row().length = Math.min(row().length, col);
        } else if (cmd === 'J') {
          row().length = Math.min(row().length, col);
          rows.length = r + 1;
        }
        while (rows.length <= r) rows.push([]);
        i = j;
      } else if (ch === '\u001b') {
        i += 1; // a two-character code (save or restore the cursor): not needed here
      } else if (ch === '\n') {
        r += 1;
        col = 0;
        while (rows.length <= r) rows.push([]);
      } else if (ch === '\r') {
        col = 0;
      } else {
        const line = row();
        while (line.length < col) line.push(' ');
        line[col] = ch;
        col += 1;
      }
    }
    return rows.map((line) => Array.from(line, (x) => x ?? ' ').join('').trimEnd()).join('\n').replace(/\n+$/, '');
  };

  const waitFor = async (text, ms = 8000) => {
    const until = Date.now() + ms;
    for (;;) {
      const now = screen();
      if (typeof text === 'string' ? now.includes(text) : text.test(now)) return now;
      if (Date.now() > until) throw new Error(`the screen never showed ${text}:\n${now}`);
      await sleep(20);
    }
  };
  return { input, output, screen, waitFor, press: (keys) => input.write(keys), raw: () => raw };
}

/**
 * A fake Constella with the routes the guided setup calls. Options:
 *   sources   what memory_recall returns
 *   notes     what notes_recent returns
 *   importer  false = an older server (404), else a function (body, calls) => { status, body } for the POST,
 *             and `jobs` (a list of answers the GET gives, one per call, the last one repeated)
 */
export async function fakeServer({ sources = [], notes = [], importer = null, jobs = [] } = {}) {
  const calls = [];
  let polls = 0;
  const server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      let body = null;
      try {
        body = JSON.parse(data);
      } catch {
        body = data;
      }
      calls.push({ method: req.method, path: url.pathname, headers: req.headers, body });
      const json = (status, value) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(value));
      };
      // The browser sign-in (the real page signs the person in; the fake one sends the "browser" straight back).
      if (url.pathname === '/mcp/oauth/register') return json(201, { client_id: 'client_1' });
      if (url.pathname === '/mcp/oauth/authorize') {
        const back = new URL(url.searchParams.get('redirect_uri'));
        back.searchParams.set('code', 'one_time_code');
        back.searchParams.set('state', url.searchParams.get('state'));
        res.writeHead(302, { location: back.toString() });
        return res.end();
      }
      if (url.pathname === '/mcp/oauth/token') return json(200, { access_token: 'cot_access' });
      if (url.pathname === '/mcp/oauth/api-key') return json(200, { api_key: FAKE_KEY, email: 'mia@example.com' });
      if (url.pathname === '/mcp/oauth/revoke') return json(200, {});
      if (req.headers.authorization !== `Bearer ${FAKE_KEY}`) return json(401, { detail: { code: 'bad_key', message: 'no' } });
      if (url.pathname === '/platform/v1/me/tools' && req.method === 'GET') return json(200, { tools: [] });
      if (url.pathname === '/platform/v1/me/tools/memory_recall') return json(200, { result: { sources } });
      if (url.pathname === '/platform/v1/me/tools/notes_recent') return json(200, { result: notes });
      if (url.pathname === '/platform/v1/me/teams/invites/accept') return json(200, { team_name: 'Acme', team_id: 't_1', box_id: 'team:t_1' });
      if (url.pathname === '/platform/v1/me/import' && req.method === 'POST' && importer) {
        if (!body || typeof body !== 'object' || typeof body.text !== 'string') return json(422, { detail: [{ msg: 'field required' }] });
        const answer = importer(body, calls);
        return json(answer.status, answer.body);
      }
      if (url.pathname.startsWith('/platform/v1/me/import/') && req.method === 'GET' && importer) {
        const answer = jobs[Math.min(polls, jobs.length - 1)];
        polls += 1;
        return answer ? json(200, answer) : json(404, { detail: { code: 'not_found', message: 'no such job' } });
      }
      return json(404, { detail: 'Not Found' });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    calls,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

/** One answer of the job route, with every field the server sends. `over` changes some. */
export function job(over = {}) {
  return {
    job_id: 'job_1',
    file_name: 'CLAUDE.md',
    status: 'running',
    step: 'reading',
    parts_read: 0,
    parts_total: 2,
    complete: false,
    stopped: null,
    library_status: 'indexing',
    lines: 412,
    counts: { found: 0, saved: 0, new: 0, updated: 0, kept: 0, removed: 0, skipped: 0 },
    kinds: { rule: 0, decision: 0, lesson: 0, fact: 0 },
    titles: [],
    pinned_to: 'acme/api',
    upgrade_url: null,
    error: null,
    ...over,
  };
}

/** Folders for one test, with fake `claude` / `codex` programs on PATH for the tools named in `tools`. */
export function sandbox({ tools = [], cursor = false } = {}) {
  const dir = tempDir('constella-guided-');
  const home = path.join(dir, 'home');
  const cursorHome = path.join(dir, 'cursor');
  const bin = path.join(dir, 'bin');
  const log = path.join(dir, 'calls.log');
  fs.mkdirSync(bin, { recursive: true });
  if (cursor) fs.mkdirSync(cursorHome);
  fs.mkdirSync(path.join(dir, 'codex'));
  for (const tool of tools) {
    const script = `#!/bin/sh
echo "${tool} $*" >> "${log}"
if [ "${tool}" = "codex" ] && [ "$1" != "--version" ] && [ -n "$CODEX_HOME" ] && [ ! -d "$CODEX_HOME" ]; then
  echo "WARNING: proceeding, even though we could not create PATH aliases: CODEX_HOME points to \\"$CODEX_HOME\\", but that path does not exist" >&2
  echo "Error: failed to resolve CODEX_HOME" >&2; exit 1
fi
if [ "${tool}" = "codex" ] && [ "$1" = "mcp" ] && [ "$2" = "list" ]; then echo "constella   http://x/mcp   -   enabled   Bearer token"; exit 0; fi
if [ "${tool}" = "claude" ] && [ "$1" = "mcp" ] && [ "$2" = "get" ]; then echo "No MCP server found"; exit 1; fi
exit 0
`;
    fs.writeFileSync(path.join(bin, tool), script, { mode: 0o755 });
  }
  const env = (extra = {}) =>
    cleanEnv({
      PATH: `${bin}:/usr/bin:/bin`,
      CONSTELLA_HOME: home,
      CONSTELLA_CURSOR_HOME: cursorHome,
      CODEX_HOME: path.join(dir, 'codex'),
      CLAUDE_CONFIG_DIR: path.join(dir, 'claude'),
      CONSTELLA_OPENCODE_HOME: path.join(dir, 'no-opencode'),
      ...extra,
    });
  return { dir, home, env, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []) };
}
