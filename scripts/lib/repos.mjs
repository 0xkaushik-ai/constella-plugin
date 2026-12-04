// The repos this machine has worked in, kept in one small file every tool shares:
//   ~/.constella/repos.json   (CONSTELLA_HOME when set; the same folder as credentials.json)
// Claude Code, Codex and the `constella` CLI all read and write it, so it survives plugin updates and never
// touches anyone's CLAUDE.md or AGENTS.md.
//
// It remembers WHERE a repo is on this machine and WHAT it is about. It never stores WHICH memory box a repo
// uses: that is read fresh from the repo's own `.constella.json` every time (`folderBox`, `repoTeams`). So a
// link or an unlink takes effect at once, and an old list can never send memory to the wrong box. Rule:
// the box follows the repo.
//
// What it reads to describe a repo, all on this machine and never sent to Constella: folder names, the
// `description` in package.json / pyproject.toml / Cargo.toml, and the first plain paragraph of CLAUDE.md,
// AGENTS.md or README.md. Never `.env` files, keys or source code. Everything here is safe: on any problem
// it returns an empty value and never throws.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolveRepoScope } from './api.mjs';
import { normalizeRepo, readRepoConfig } from './repo.mjs';
import { isTeamAccessDenied, sharedStateDir } from './state.mjs';

const MAX_REPOS = 60;
const MAX_DIRS = 6;
const SUMMARY_CUT = 160;
const DOC_BYTES = 4096;
const SCAN_CHILDREN = 60;
const SCAN_REPOS = 15;

const MANIFESTS = ['package.json', 'pyproject.toml', 'requirements.txt', 'Cargo.toml', 'go.mod', 'pubspec.yaml', 'Gemfile', 'Package.swift'];
const DOCS = ['CLAUDE.md', 'AGENTS.md', 'README.md'];
const SKIP_DIRS = new Set([
  'node_modules', 'venv', '.venv', 'env', 'dist', 'build', 'out', 'target', 'coverage', 'tmp', 'temp', 'logs',
  '__pycache__', 'vendor', 'test', 'tests', 'spec', '__tests__', 'docs', 'scripts', 'assets', 'public', 'static',
]);
// Never git repos of their own worth listing, when scanning a folder of repos.
const SCAN_SKIP = new Set(['node_modules', 'venv', '.venv', 'library', 'applications']);
// Folders that hold the real parts of a repo one level down ("products/canvas", "packages/ui").
const CONTAINERS = new Set(['apps', 'packages', 'products', 'services', 'modules', 'core', 'libs']);

/** The shared list's path. */
export function reposFile(env = process.env) {
  return path.join(sharedStateDir(env), 'repos.json');
}

/** The saved list as { repos: { [repo]: entry } }; empty when missing or unreadable. */
export function loadRepos(env = process.env) {
  try {
    const raw = JSON.parse(fs.readFileSync(reposFile(env), 'utf8'));
    const repos = raw && typeof raw.repos === 'object' && !Array.isArray(raw.repos) ? raw.repos : {};
    return { repos };
  } catch {
    return { repos: {} };
  }
}

/** Write the list (newest MAX_REPOS only), through a temp file and a rename. Returns true on success. */
function saveRepos(env, data) {
  try {
    const file = reposFile(env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const entries = Object.entries(data.repos)
      .sort((a, b) => Number(b[1].last_seen || 0) - Number(a[1].last_seen || 0))
      .slice(0, MAX_REPOS);
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, repos: Object.fromEntries(entries) }, null, 2));
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function readHead(file, bytes = DOC_BYTES) {
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(bytes);
    const n = fs.readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, n).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/** Names of the plain (not hidden, not build or test) folders directly inside `dir`, sorted. */
function partFolders(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.') && !SKIP_DIRS.has(d.name.toLowerCase()))
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
}

/**
 * A cheap fingerprint of what the profile is read from: the top folder names plus the size and change time
 * of each manifest and doc file. The profile is read again only when this changes.
 */
export function profileHash(top) {
  const h = crypto.createHash('sha1');
  h.update(partFolders(top).slice(0, 80).join('/'));
  for (const name of [...MANIFESTS, ...DOCS]) {
    try {
      const st = fs.statSync(path.join(top, name));
      h.update(`|${name}:${st.size}:${Math.floor(st.mtimeMs)}`);
    } catch {
      /* not there */
    }
  }
  return h.digest('hex').slice(0, 16);
}

/** One line, cut to `max` characters with "…" when cut. */
function cut(text, max) {
  const t = String(text ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
}

/** The first plain paragraph of a markdown file: no headings, badges, pictures, HTML, tables or code. */
const BOILERPLATE = /^(this file (provides|gives|contains)|guidance for (claude|codex|ai)|instructions for (claude|codex|ai|agents))/i;

export function firstParagraph(markdown) {
  const lines = String(markdown || '').replace(/\r\n?/g, '\n').split('\n');
  let para = [];
  let fence = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith('```') || line.startsWith('~~~')) {
      fence = !fence;
      if (para.length) break;
      continue;
    }
    if (fence) continue;
    // "This file provides guidance to Claude Code ..." says nothing about the repo: skip that paragraph.
    if (!line && para.length && BOILERPLATE.test(para.join(' '))) {
      para = [];
      continue;
    }
    const skip =
      !line ||
      line.startsWith('#') ||
      line.startsWith('<') ||
      line.startsWith('|') ||
      line.startsWith('![') ||
      line.startsWith('[![') ||
      line.startsWith('---') ||
      line.startsWith('===') ||
      /^[-*+]\s|^\d+\.\s/.test(line);
    if (skip) {
      if (para.length) break;
      continue;
    }
    para.push(line);
  }
  if (BOILERPLATE.test(para.join(' '))) return '';
  return para
    .join(' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_`]/g, '')
    .trim();
}

/** The `description = "..."` of a TOML manifest (pyproject.toml, Cargo.toml), or ''. */
function tomlDescription(text) {
  const m = String(text || '').match(/^\s*description\s*=\s*["']([^"'\n]+)["']/m);
  return m ? m[1] : '';
}

/** What a repo is made with, from its manifest files: e.g. ["Python", "FastAPI"]. At most 5. */
function stackOf(top) {
  const out = [];
  const add = (v) => v && !out.includes(v) && out.push(v);
  const pkgText = readHead(path.join(top, 'package.json'), 16384);
  if (pkgText) {
    add('JavaScript/TypeScript');
    let deps = {};
    try {
      const pkg = JSON.parse(pkgText);
      deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    } catch {
      /* a package.json cut at 16 KB is still a JS repo */
    }
    for (const [dep, label] of [['next', 'Next.js'], ['react', 'React'], ['electron', 'Electron'], ['vue', 'Vue'], ['svelte', 'Svelte'], ['express', 'Express'], ['fastify', 'Fastify'], ['react-native', 'React Native']]) {
      if (dep in deps) add(label);
    }
  }
  const py = `${readHead(path.join(top, 'pyproject.toml'))}\n${readHead(path.join(top, 'requirements.txt'))}`.toLowerCase();
  if (py.trim()) {
    add('Python');
    for (const [dep, label] of [['fastapi', 'FastAPI'], ['django', 'Django'], ['flask', 'Flask']]) {
      if (new RegExp(`(^|[^a-z])${dep}([^a-z]|$)`, 'm').test(py)) add(label);
    }
  }
  if (fs.existsSync(path.join(top, 'Cargo.toml'))) add('Rust');
  if (fs.existsSync(path.join(top, 'go.mod'))) add('Go');
  if (fs.existsSync(path.join(top, 'pubspec.yaml'))) add('Flutter/Dart');
  if (fs.existsSync(path.join(top, 'Gemfile'))) add('Ruby');
  if (fs.existsSync(path.join(top, 'Package.swift'))) add('Swift');
  return out.slice(0, 5);
}

/** The main parts of a repo: its top folders, with one level more for "products/", "packages/" and the like. */
function areasOf(top) {
  const inner = [];
  const plain = [];
  for (const name of partFolders(top)) {
    const children = CONTAINERS.has(name.toLowerCase()) ? partFolders(path.join(top, name)).slice(0, 6) : [];
    if (children.length) children.forEach((child) => inner.push(`${name}/${child}`));
    else plain.push(name);
  }
  // The parts inside products/, packages/, core/... say most about a repo: they go first.
  return [...inner, ...plain].slice(0, 10);
}

/**
 * Describe a repo from its own files, on this machine, in a few milliseconds: { summary, stack, areas }.
 * `summary` is the manifest description, else the first plain paragraph of CLAUDE.md, AGENTS.md or README.md.
 */
export function readProfile(top) {
  let summary = '';
  try {
    summary = JSON.parse(readHead(path.join(top, 'package.json'), 16384)).description || '';
  } catch {
    /* none */
  }
  if (!summary) summary = tomlDescription(readHead(path.join(top, 'pyproject.toml')));
  if (!summary) summary = tomlDescription(readHead(path.join(top, 'Cargo.toml')));
  for (const doc of DOCS) {
    if (summary) break;
    summary = firstParagraph(readHead(path.join(top, doc)));
  }
  return { summary: cut(summary, SUMMARY_CUT), stack: stackOf(top), areas: areasOf(top) };
}

/**
 * Add or refresh one repo in the shared list: its folder goes first in `dirs`, `last_seen` becomes now, and the
 * profile is read again only when its fingerprint changed. Returns the entry, or null when `top` is not usable.
 */
export function recordRepo(env, { top, repo, now = Date.now() } = {}) {
  const key = normalizeRepo(repo);
  if (!key || !top || !isDir(top)) return null;
  const data = loadRepos(env);
  const old = data.repos[key] && typeof data.repos[key] === 'object' ? data.repos[key] : {};
  const dirs = [top, ...(Array.isArray(old.dirs) ? old.dirs : []).filter((d) => typeof d === 'string' && d !== top && isDir(d))].slice(0, MAX_DIRS);
  const hash = profileHash(top);
  const keepProfile = old.profile_hash === hash && old.profile && typeof old.profile === 'object';
  const entry = {
    repo: key,
    dirs,
    last_seen: now,
    profile_hash: hash,
    profile: keepProfile ? old.profile : readProfile(top),
  };
  data.repos[key] = entry;
  saveRepos(env, data);
  return entry;
}

/**
 * Record the repos a folder scan found, with one read and one write. Returns their entries.
 * A scan is not a visit: a folder already known keeps its place, a new folder goes LAST (a second clone never
 * takes the place of the main one), the profile comes from the repo's main folder, and `last_seen` stays, so
 * repos really worked in stay on top.
 */
export function recordRepos(env, found, now = Date.now()) {
  const data = loadRepos(env);
  const touched = new Set();
  for (const { top, repo } of found) {
    const key = normalizeRepo(repo);
    if (!key || !top || !isDir(top)) continue;
    const old = data.repos[key] && typeof data.repos[key] === 'object' ? data.repos[key] : {};
    const oldDirs = (Array.isArray(old.dirs) ? old.dirs : []).filter((d) => typeof d === 'string' && isDir(d));
    const dirs = (oldDirs.includes(top) ? oldDirs : [...oldDirs, top]).slice(0, MAX_DIRS);
    const main = dirs[0];
    const hash = profileHash(main);
    const keep = old.profile_hash === hash && old.profile && typeof old.profile === 'object';
    data.repos[key] = {
      repo: key,
      dirs,
      last_seen: Number(old.last_seen) || now - 1,
      profile_hash: hash,
      profile: keep ? old.profile : readProfile(main),
    };
    touched.add(key);
  }
  if (touched.size) saveRepos(env, data);
  return [...touched].map((key) => data.repos[key]);
}

/** The `origin` URL of the git repo at `top`, read from its config file (no git process). '' when unknown. */
export function originOf(top) {
  try {
    let gitDir = path.join(top, '.git');
    if (fs.statSync(gitDir).isFile()) {
      // A worktree or submodule: ".git" is a file that points at the real git folder.
      const m = fs.readFileSync(gitDir, 'utf8').match(/^gitdir:\s*(.+)$/m);
      if (!m) return '';
      gitDir = path.resolve(top, m[1].trim());
      const common = path.join(gitDir, 'commondir');
      if (fs.existsSync(common)) gitDir = path.resolve(gitDir, fs.readFileSync(common, 'utf8').trim());
    }
    const config = fs.readFileSync(path.join(gitDir, 'config'), 'utf8');
    const section = config.split(/^\s*\[/m).find((s) => /^remote\s+"origin"\s*\]/.test(s));
    const url = section && section.match(/^\s*url\s*=\s*(.+)$/m);
    return url ? url[1].trim() : '';
  } catch {
    return '';
  }
}

/** The repo name for a git folder, the way the hooks name it: `.constella.json` repo, else origin, else folder. */
export function repoNameOf(top) {
  const config = readRepoConfig(top);
  return (config && config.repo) || normalizeRepo(originOf(top)) || normalizeRepo(path.basename(top));
}

/**
 * The git repos directly inside `dir` (one level, no deeper), for a session started in a folder of repos such as
 * "~/Documents/Code". Reads only folder entries and git config files. Returns [{ top, repo }], at most 15.
 */
export function scanChildren(dir) {
  const out = [];
  if (!dir || !isDir(dir)) return out;
  let names = [];
  try {
    names = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.') && !SCAN_SKIP.has(d.name.toLowerCase()))
      .map((d) => d.name)
      .sort()
      .slice(0, SCAN_CHILDREN);
  } catch {
    return out;
  }
  for (const name of names) {
    const top = path.join(dir, name);
    if (!fs.existsSync(path.join(top, '.git'))) continue;
    const repo = repoNameOf(top);
    if (repo) out.push({ top, repo });
    if (out.length >= SCAN_REPOS) break;
  }
  return out;
}

/**
 * The memory box of one folder of a repo, read fresh from its `.constella.json` (and the plugin's save_to
 * setting): { repo, team, teamName, recallScope, saveTo, shared }. A team this account was refused by in the
 * last hour counts as no team.
 */
export function folderBox(env, top, repo = '') {
  const config = readRepoConfig(top);
  const denied = Boolean(config && isTeamAccessDenied(env, config.team));
  const resolved = resolveRepoScope({ env, repoConfig: config, detectedRepo: repo || repoNameOf(top), deniedTeam: denied });
  return { ...resolved, teamName: config && resolved.shared ? config.teamName : '' };
}

/** The folders of `repo` on this machine that still exist, newest first. */
export function foldersOf(env, repo, data = loadRepos(env)) {
  const entry = data.repos[normalizeRepo(repo)];
  return entry && Array.isArray(entry.dirs) ? entry.dirs.filter((d) => typeof d === 'string' && isDir(d)) : [];
}

/**
 * Which team boxes `repo` is linked to on this machine, read fresh from the `.constella.json` in each of its
 * folders. Returns { known, teams: Set<"team:<id>"> }. `known` is false when no folder of it is on this machine:
 * then nothing can be said about it.
 */
export function repoTeams(env, repo, data = loadRepos(env)) {
  const teams = new Set();
  const dirs = foldersOf(env, repo, data);
  for (const dir of dirs) {
    const box = folderBox(env, dir, repo);
    if (box.shared && box.team) teams.add(box.team);
  }
  return { known: dirs.length > 0, teams };
}

/** "~/Documents/Code/x" instead of "/Users/me/Documents/Code/x". */
export function shortDir(dir) {
  const home = os.homedir();
  return dir === home ? '~' : dir.startsWith(home + path.sep) ? `~${dir.slice(home.length)}` : dir;
}

/**
 * The repos to show the AI, each with the box of the folder shown. `first` (scanned folders) come first, then
 * the rest of the list by `last_seen`. `keep(row)` filters. Returns rows: { repo, dir, box, profile }.
 * When a repo has several folders, the one linked to a team is shown (its box is the repo's shared one).
 */
export function listRepos(env, { first = [], exclude = [], keep = () => true, limit = 10 } = {}) {
  const data = loadRepos(env);
  const skip = new Set(exclude.map(normalizeRepo).filter(Boolean));
  const order = [];
  for (const { repo } of first) order.push(normalizeRepo(repo));
  const rest = Object.values(data.repos)
    .filter((e) => e && typeof e === 'object')
    .sort((a, b) => Number(b.last_seen || 0) - Number(a.last_seen || 0))
    .map((e) => normalizeRepo(e.repo));
  for (const key of rest) order.push(key);
  const rows = [];
  const seen = new Set();
  for (const key of order) {
    if (!key || seen.has(key) || skip.has(key)) continue;
    seen.add(key);
    const entry = data.repos[key];
    const dirs = foldersOf(env, key, data);
    if (!entry || !dirs.length) continue;
    const boxes = dirs.map((dir) => ({ dir, box: folderBox(env, dir, key) }));
    const pick = boxes.find((b) => b.box.shared) || boxes[0];
    const row = { repo: key, dir: pick.dir, box: pick.box, profile: entry.profile || {} };
    if (!keep(row)) continue;
    rows.push(row);
    if (rows.length >= limit) break;
  }
  return rows;
}
