// What the guided `constella setup` draws: the name banner, a tree of steps that spin and then turn done, a
// progress bar, and the tips box. Everything here builds plain strings (easy to test) except `liveBlock`, which
// redraws its lines in place on a real terminal. No npm packages. Colors are off when NO_COLOR is set.

import readline from 'node:readline';

export const SPIN_FRAMES = ['◒', '◐', '◓', '◑'];
const ESC = '\u001b[';
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;

/** `text` with every color and cursor code taken out. */
export function stripAnsi(text) {
  return String(text ?? '').replace(ANSI, '');
}

/** How many columns `text` takes on screen (codes do not count; wide characters are rare here and count as one). */
export function width(text) {
  return [...stripAnsi(text)].length;
}

/** True when colors may be used: not with NO_COLOR, not on a "dumb" terminal. */
export function colorOn(env = process.env) {
  return !env.NO_COLOR && env.TERM !== 'dumb';
}

/** A small set of color functions. With `on` false each one returns its text unchanged. */
export function paint(on = true) {
  const wrap = (open, close) => (text) => (on ? `${ESC}${open}m${text}${ESC}${close}m` : String(text));
  return {
    on,
    dim: wrap('2', '22'),
    bold: wrap('1', '22'),
    green: wrap('32', '39'),
    cyan: wrap('36', '39'),
    yellow: wrap('33', '39'),
    red: wrap('31', '39'),
    gray: wrap('90', '39'),
    blue: wrap('34', '39'),
    /** One of the 256 terminal colors, by number. */
    n: (code) => wrap(`38;5;${code}`, '39'),
  };
}

const BANNER = [
  ' ██████╗ ██████╗ ███╗   ██╗███████╗████████╗███████╗██╗     ██╗      █████╗ ',
  '██╔════╝██╔═══██╗████╗  ██║██╔════╝╚══██╔══╝██╔════╝██║     ██║     ██╔══██╗',
  '██║     ██║   ██║██╔██╗ ██║███████╗   ██║   █████╗  ██║     ██║     ███████║',
  '██║     ██║   ██║██║╚██╗██║╚════██║   ██║   ██╔══╝  ██║     ██║     ██╔══██║',
  '╚██████╗╚██████╔╝██║ ╚████║███████║   ██║   ███████╗███████╗███████╗██║  ██║',
  ' ╚═════╝ ╚═════╝ ╚═╝  ╚═══╝╚══════╝   ╚═╝   ╚══════╝╚══════╝╚══════╝╚═╝  ╚═╝',
];
// Top to bottom: soft violet fading into teal (256-color numbers, which every color terminal has).
const FADE = [141, 105, 111, 75, 80, 79];
export const TAGLINE = 'One memory for all your coding agents.';

/**
 * Screen 1, as lines. The big name needs 80 columns; a narrower window gets one line.
 * `columns` is the window width, `version` the plugin's version.
 */
export function banner({ columns = 80, version = '', c = paint(false) } = {}) {
  const v = version ? `v${version}` : '';
  if (columns < 80) return ['', `${c.n(80)('✦')} ${c.bold('Constella')}  ${TAGLINE}${v ? `  ${c.dim(v)}` : ''}`, ''];
  const stars = `   ${c.n(141)('✦')}${c.dim('───·───')}${c.n(79)('✦')}   ${TAGLINE}`;
  const gap = ' '.repeat(Math.max(2, 76 - width(stars) - v.length));
  return ['', ...BANNER.map((line, i) => c.n(FADE[i])(line)), `${stars}${gap}${c.dim(v)}`, ''];
}

/** A 10-cell progress bar: bar(1, 2) -> "▓▓▓▓▓░░░░░". */
export function bar(done, total, cells = 10) {
  const share = total > 0 ? Math.max(0, Math.min(1, done / total)) : 0;
  const full = Math.round(share * cells);
  return `${'▓'.repeat(full)}${'░'.repeat(cells - full)}`;
}

/**
 * One line of a step tree. `state`: 'spin' (still going), 'done', 'warn', 'fail', 'wait' (not started), 'info'.
 * `frame` picks the spinner picture. `indent` is the text before the mark ("│  " inside a tree).
 */
export function stepLine({ state = 'done', text = '', frame = 0, indent = '│  ', c = paint(false) } = {}) {
  const mark =
    state === 'spin' ? c.cyan(SPIN_FRAMES[frame % SPIN_FRAMES.length])
    : state === 'done' ? c.green('◆')
    : state === 'warn' ? c.yellow('▲')
    : state === 'fail' ? c.red('■')
    : state === 'info' ? c.blue('●')
    : c.dim('◇');
  return `${c.gray(indent)}${mark} ${text}`;
}

/** Cut `text` to `max` columns, with "…" when cut. */
export function fit(text, max) {
  const chars = [...String(text ?? '')];
  if (chars.length <= max) return chars.join('');
  return `${chars.slice(0, Math.max(0, max - 1)).join('').trimEnd()}…`;
}

/** Break `text` into lines of at most `max` columns, at spaces. A word longer than `max` stays whole. */
export function wrap(text, max) {
  const lines = [];
  let line = '';
  for (const word of String(text ?? '').split(/\s+/).filter(Boolean)) {
    if (line && line.length + 1 + word.length > max) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) lines.push(line);
  return lines;
}

/**
 * The tips box, as lines:
 *   ╭ Tips for getting started ──────╮
 *   │ 1. ...                         │
 *   ╰────────────────────────────────╯
 * `tips` is a list of strings or of [first line, more lines...]; they are numbered and wrapped to fit.
 */
export function tipsBox(title, tips, { columns = 80, c = paint(false) } = {}) {
  const inner = Math.max(30, Math.min(64, columns - 4));
  const body = [];
  tips.forEach((tip, i) => {
    const parts = Array.isArray(tip) ? tip : [tip];
    parts.forEach((part, j) => {
      wrap(part, inner - 3).forEach((line, k) => body.push(`${j === 0 && k === 0 ? `${i + 1}.` : '  '} ${line}`));
    });
  });
  const head = `╭ ${title} `;
  const top = `${head}${'─'.repeat(Math.max(0, inner + 3 - width(head)))}╮`;
  return [
    c.gray(top),
    ...body.map((line) => `${c.gray('│')} ${line}${' '.repeat(Math.max(0, inner - width(line)))} ${c.gray('│')}`),
    c.gray(`╰${'─'.repeat(inner + 2)}╯`),
  ];
}

/** How many terminal rows these lines take in a window `columns` wide (a long line wraps). */
function rowsOf(lines, columns) {
  return lines.reduce((n, line) => n + Math.max(1, Math.ceil(width(line) / Math.max(1, columns))), 0);
}

/**
 * A block of lines that is drawn again in place while work runs (spinners, counters).
 * `render(frame)` returns the lines to show now. Call `stop()` when done: it draws one last time and leaves the
 * lines on screen (`stop({ clear: true })` wipes them instead). The cursor is hidden while the block is live, and shown again on stop or Ctrl-C.
 */
export function liveBlock(output, render, { everyMs = 90 } = {}) {
  let frame = 0;
  let drawn = 0;
  let last = null;
  let stopped = false;
  const columns = () => output.columns || 80;
  const draw = (force = false) => {
    const lines = render(frame);
    const body = `${lines.join('\n')}\n`;
    if (!force && body === last) return;
    let text = '';
    if (drawn) text += `${ESC}${drawn}A`; // back up to the block's first row
    text += `\r${ESC}J`; // and clear from there down
    text += body;
    drawn = rowsOf(lines, columns());
    last = body;
    output.write(text);
  };
  const showCursor = () => output.write(`${ESC}?25h`);
  const onSignal = () => {
    showCursor();
    process.exit(130);
  };
  output.write(`${ESC}?25l`);
  process.once('SIGINT', onSignal);
  draw(true);
  const timer = setInterval(() => {
    frame += 1;
    draw();
  }, everyMs);
  if (timer.unref) timer.unref();
  return {
    /** Draw now (after a value the lines show has changed). */
    update: () => {
      if (!stopped) draw();
    },
    /** End the block. Its last lines stay on screen, or with `clear: true` they are wiped. */
    stop: ({ clear = false } = {}) => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      if (clear) output.write(`${drawn ? `${ESC}${drawn}A` : ''}\r${ESC}J`);
      else draw();
      process.removeListener('SIGINT', onSignal);
      showCursor();
    },
  };
}

/**
 * Wait for the person to press Enter. Resolves true on Enter, false on Ctrl-C or Esc.
 * The keyboard is read one key at a time, so nothing typed shows on screen.
 */
export function pressEnter(input) {
  return new Promise((resolve) => {
    readline.emitKeypressEvents(input);
    const raw = Boolean(input.isTTY && input.setRawMode);
    if (raw) input.setRawMode(true);
    input.resume();
    const finish = (value) => {
      input.removeListener('keypress', onKey);
      if (raw) input.setRawMode(false);
      input.pause();
      resolve(value);
    };
    const onKey = (_text, key = {}) => {
      if (key.name === 'return' || key.name === 'enter') finish(true);
      else if ((key.ctrl && key.name === 'c') || key.name === 'escape') finish(false);
    };
    input.on('keypress', onKey);
  });
}

/** 1 -> "1 rule", 2 -> "2 rules". */
export function count(n, word, plural = `${word}s`) {
  return `${n} ${n === 1 ? word : plural}`;
}
