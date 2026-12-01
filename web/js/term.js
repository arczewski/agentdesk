// Minimal xterm-compatible terminal emulator + the bottom terminal panel.
// Written from scratch (no xterm.js) to keep the dependency surface at zero.

import { icon } from './icons.js';
import { h, api, b64ToBytes, clear, toast, guard, app, S, ctxMenu, confirmDlg } from './util.js';

const PAL = ['#2e3436', '#e06c75', '#5fbf87', '#e5c07b', '#5c9ded', '#c678dd', '#56b6c2', '#d0d0d0',
  '#6b7078', '#ff7b84', '#7ee2a8', '#f5d98b', '#7fb4ff', '#dc95ee', '#78d6e4', '#ffffff'];
const DEF_FG = '#d8d8d8', DEF_BG = '#18191b';

function color256(n) {
  if (n < 16) return PAL[n];
  if (n < 232) {
    n -= 16;
    const v = x => (x ? 55 + x * 40 : 0);
    return `rgb(${v(Math.floor(n / 36))},${v(Math.floor(n / 6) % 6)},${v(n % 6)})`;
  }
  const l = 8 + (n - 232) * 10;
  return `rgb(${l},${l},${l})`;
}
const colorOf = c => (typeof c === 'string' ? c : color256(c));

// attr flags
const BOLD = 1, DIM = 2, ITALIC = 4, UNDER = 8, INVERSE = 16, HIDDEN = 32, STRIKE = 64;

function mkAttr(fg, bg, flags) { return { fg, bg, flags, css: null }; }
const DEFAULT = mkAttr(-1, -1, 0);

function cssOf(a) {
  if (a.css !== null) return a.css;
  let fg = a.fg, bg = a.bg;
  if (a.flags & INVERSE) { const t = fg; fg = bg; bg = t; if (fg === -1) fg = DEF_BG; if (bg === -1) bg = DEF_FG; }
  let s = '';
  if (fg !== -1) s += `color:${typeof fg === 'number' && fg < 8 && (a.flags & BOLD) ? PAL[fg + 8] : colorOf(fg)};`;
  if (bg !== -1) s += `background:${colorOf(bg)};`;
  if (a.flags & BOLD) s += 'font-weight:bold;';
  if (a.flags & DIM) s += 'opacity:.6;';
  if (a.flags & ITALIC) s += 'font-style:italic;';
  if (a.flags & (UNDER | STRIKE)) s += `text-decoration:${a.flags & UNDER ? 'underline ' : ''}${a.flags & STRIKE ? 'line-through' : ''};`;
  if (a.flags & HIDDEN) s += 'color:transparent;';
  a.css = s;
  return s;
}

const DEC_GFX = { j: '┘', k: '┐', l: '┌', m: '└', n: '┼', q: '─', t: '├', u: '┤', v: '┴', w: '┬', x: '│', a: '▒', '`': '◆', f: '°', g: '±', o: '⎺', s: '⎽', y: '≤', z: '≥', '{': 'π', '|': '≠', '}': '£', '~': '·' };

function wcwidth(cp) {
  if (cp < 0x300) return 1;
  if ((cp >= 0x300 && cp <= 0x36f) || (cp >= 0x200b && cp <= 0x200f) || (cp >= 0xfe00 && cp <= 0xfe0f) || cp === 0x20e3 || (cp >= 0x1ab0 && cp <= 0x1aff) || (cp >= 0x1dc0 && cp <= 0x1dff) || (cp >= 0x20d0 && cp <= 0x20ff) || (cp >= 0xe0100 && cp <= 0xe01ef)) return 0;
  if ((cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0x303e) || (cp >= 0x3041 && cp <= 0x33ff) || (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0xa000 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) || (cp >= 0x1f680 && cp <= 0x1f6ff) || (cp >= 0x20000 && cp <= 0x3fffd)) return 2;
  return 1;
}

class Line {
  constructor(cols, attr) {
    this.chars = new Array(cols).fill(' ');
    this.attrs = new Array(cols).fill(attr);
    this.el = document.createElement('div');
    this.el.className = 'trow';
    this.dirty = true;
  }
}

class Buf {
  constructor(term, alt) {
    this.t = term;
    this.alt = alt;
    this.lines = [];
    this.el = h('div', { class: `term-buf ${alt ? 'hidden' : ''}` });
    for (let i = 0; i < term.rows; i++) this.push(this.blank());
  }
  blank() { return new Line(this.t.cols, this.t.eraseAttr()); }
  push(l) { this.lines.push(l); this.el.appendChild(l.el); this.t.markDirty(l); }
  get ybase() { return this.lines.length - this.t.rows; }
  line(y) { return this.lines[this.ybase + y]; }
}

export class Terminal {
  constructor(container, { onData, onResize, scrollback = 5000 }) {
    this.onData = onData || (() => {});
    this.onResize = onResize || (() => {});
    this.scrollback = scrollback;
    this.cols = 80; this.rows = 24;
    this.dirty = new Set();
    this.root = h('div', { class: 'term', tabindex: '-1' });
    this.viewport = h('div', { class: 'term-viewport' });
    this.input = h('textarea', { class: 'term-input', autocomplete: 'off', autocorrect: 'off', autocapitalize: 'off', spellcheck: 'false', tabindex: '0' });
    this.measure = h('span', { class: 'term-measure' }, 'W'.repeat(40));
    this.root.append(this.viewport, this.input, this.measure);
    container.appendChild(this.root);
    this.reset();
    this.bind();
    this.ro = new ResizeObserver(() => this.fit());
    this.ro.observe(this.root);
  }

  reset() {
    this.attr = DEFAULT;
    this._erase = null;
    this.x = 0; this.y = 0; this.wrapPending = false;
    this.top = 0; this.bottom = this.rows - 1;
    this.saved = null;
    this.modes = { appCursor: false, autowrap: true, cursorVisible: true, bracketed: false, mouse: 0, mouseSgr: false, focus: false, insert: false, origin: false, appKeypad: false };
    this.g0gfx = false;
    this.state = 0; this.params = ''; this.inter = ''; this.str = '';
    this.decoder = new TextDecoder('utf-8');
    clear(this.viewport);
    this.normal = new Buf(this, false);
    this.altb = new Buf(this, true);
    this.buf = this.normal;
    this.viewport.append(this.normal.el, this.altb.el);
    this.stick = true;
  }

  eraseAttr() {
    if (this.attr.bg === -1) return DEFAULT;
    if (!this._erase || this._erase.bg !== this.attr.bg) this._erase = mkAttr(-1, this.attr.bg, 0);
    return this._erase;
  }

  markDirty(l) { l.dirty = true; this.dirty.add(l); this.schedule(); }

  schedule() {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => { this.raf = 0; this.render(); });
  }

  // ---------------------------------------------------------------- input
  bind() {
    this.root.addEventListener('mousedown', () => { this.mouseDownAt = Date.now(); });
    this.root.addEventListener('mouseup', () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) this.focus();
    });
    this.root.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const sel = window.getSelection()?.toString();
      ctxMenu(e.clientX, e.clientY, [
        sel ? { label: 'Copy', action: () => navigator.clipboard.writeText(sel) } : null,
        { label: 'Paste', action: async () => this.paste(await navigator.clipboard.readText()) },
        { label: 'Clear scrollback', action: () => this.clearScrollback() },
      ]);
    });
    this.input.addEventListener('focus', () => { this.root.classList.add('focused'); if (this.modes.focus) this.onData('\x1b[I'); this.dirtyCursor(); });
    this.input.addEventListener('blur', () => { this.root.classList.remove('focused'); if (this.modes.focus) this.onData('\x1b[O'); this.dirtyCursor(); });
    this.input.addEventListener('keydown', (e) => this.keydown(e));
    this.input.addEventListener('compositionend', (e) => { if (e.data) this.onData(e.data); this.input.value = ''; });
    this.input.addEventListener('input', (e) => {
      if (e.isComposing) return;
      const v = this.input.value;
      if (v) { this.onData(v); this.input.value = ''; }
    });
    this.input.addEventListener('paste', (e) => {
      e.preventDefault();
      this.paste(e.clipboardData.getData('text/plain'));
    });
    this.viewport.addEventListener('scroll', () => {
      const v = this.viewport;
      this.stick = v.scrollTop + v.clientHeight >= v.scrollHeight - 4;
    });
    this.viewport.addEventListener('wheel', (e) => {
      if (this.modes.mouse && this.modes.mouseSgr) {
        e.preventDefault();
        const { col, row } = this.cellAt(e);
        const b = e.deltaY < 0 ? 64 : 65;
        this.onData(`\x1b[<${b};${col};${row}M`);
      } else if (this.buf.alt) {
        e.preventDefault();
        const k = e.deltaY < 0 ? (this.modes.appCursor ? '\x1bOA' : '\x1b[A') : (this.modes.appCursor ? '\x1bOB' : '\x1b[B');
        this.onData(k.repeat(Math.min(5, Math.max(1, Math.round(Math.abs(e.deltaY) / 40)))));
      }
    }, { passive: false });
  }

  cellAt(e) {
    const r = this.viewport.getBoundingClientRect();
    const col = Math.max(1, Math.min(this.cols, Math.floor((e.clientX - r.left - 8) / this.cw) + 1));
    const row = Math.max(1, Math.min(this.rows, Math.floor((e.clientY - r.top - 4) / this.ch) + 1));
    return { col, row };
  }

  focus() { this.input.focus({ preventScroll: true }); }

  paste(text) {
    if (!text) return;
    text = text.replace(/\r?\n/g, '\r');
    if (this.modes.bracketed) text = `\x1b[200~${text}\x1b[201~`;
    this.onData(text);
  }

  keydown(e) {
    if (e.isComposing || e.keyCode === 229) return;
    const mac = navigator.platform.toLowerCase().includes('mac');
    // copy / paste shortcuts
    if ((mac && e.metaKey && e.key === 'c') || (!mac && e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'c')) {
      const sel = window.getSelection()?.toString();
      if (sel) navigator.clipboard.writeText(sel);
      e.preventDefault();
      return;
    }
    if ((mac && e.metaKey && e.key === 'v') || (!mac && e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'v')) return; // paste event
    if (mac && e.metaKey) return; // leave other Cmd shortcuts to the app/browser
    const mod = (e.shiftKey ? 1 : 0) + (e.altKey ? 2 : 0) + (e.ctrlKey ? 4 : 0);
    const csi = (n, final) => (mod ? `\x1b[${n || 1};${mod + 1}${final}` : (n ? `\x1b[${n}${final}` : `\x1b[${final}`));
    const ss3 = (final) => (mod ? `\x1b[1;${mod + 1}${final}` : (this.modes.appCursor ? `\x1bO${final}` : `\x1b[${final}`));
    let s = null;
    switch (e.key) {
      case 'Enter': s = e.shiftKey || e.altKey ? '\x1b\r' : '\r'; break;
      case 'Backspace': s = e.ctrlKey ? '\x08' : (e.altKey ? '\x1b\x7f' : '\x7f'); break;
      case 'Tab': s = e.shiftKey ? '\x1b[Z' : '\t'; break;
      case 'Escape': s = '\x1b'; break;
      case 'ArrowUp': s = ss3('A'); break;
      case 'ArrowDown': s = ss3('B'); break;
      case 'ArrowRight': s = ss3('C'); break;
      case 'ArrowLeft': s = ss3('D'); break;
      case 'Home': s = ss3('H'); break;
      case 'End': s = ss3('F'); break;
      case 'PageUp': if (e.shiftKey) { this.viewport.scrollTop -= this.viewport.clientHeight; e.preventDefault(); return; } s = csi(5, '~'); break;
      case 'PageDown': if (e.shiftKey) { this.viewport.scrollTop += this.viewport.clientHeight; e.preventDefault(); return; } s = csi(6, '~'); break;
      case 'Insert': s = csi(2, '~'); break;
      case 'Delete': s = csi(3, '~'); break;
      case 'F1': s = mod ? csi(1, 'P') : '\x1bOP'; break;
      case 'F2': s = mod ? csi(1, 'Q') : '\x1bOQ'; break;
      case 'F3': s = mod ? csi(1, 'R') : '\x1bOR'; break;
      case 'F4': s = mod ? csi(1, 'S') : '\x1bOS'; break;
      case 'F5': s = csi(15, '~'); break; case 'F6': s = csi(17, '~'); break; case 'F7': s = csi(18, '~'); break;
      case 'F8': s = csi(19, '~'); break; case 'F9': s = csi(20, '~'); break; case 'F10': s = csi(21, '~'); break;
      case 'F11': s = csi(23, '~'); break; case 'F12': s = csi(24, '~'); break;
      default:
        if (e.ctrlKey && !e.altKey && e.key.length === 1) {
          const k = e.key;
          const c = k.toUpperCase().charCodeAt(0);
          if (c >= 64 && c <= 95) s = String.fromCharCode(c - 64);
          else if (k === ' ' || k === '2') s = '\x00';
          else if (k === '/' || k === '7') s = '\x1f';
          else if (k === '8') s = '\x7f';
          else if (k === '3') s = '\x1b';
          else if (k === '4') s = '\x1c';
          else if (k === '5') s = '\x1d';
          else if (k === '6') s = '\x1e';
        } else if (e.altKey && !e.ctrlKey && e.code && (e.code.startsWith('Key') || e.code.startsWith('Digit'))) {
          let ch = e.code.slice(e.code.startsWith('Key') ? 3 : 5);
          ch = e.shiftKey ? ch.toUpperCase() : ch.toLowerCase();
          s = '\x1b' + ch;
        }
    }
    if (s !== null) {
      e.preventDefault();
      this.onData(s);
      this.scrollToBottom();
    }
    // printable keys fall through to the textarea 'input' event (handles IME + layouts)
  }

  scrollToBottom() { this.stick = true; this.viewport.scrollTop = this.viewport.scrollHeight; }

  clearScrollback() {
    const b = this.normal;
    const n = b.ybase;
    for (let i = 0; i < n; i++) b.lines[i].el.remove();
    b.lines.splice(0, n);
  }

  // ---------------------------------------------------------------- sizing
  fit() {
    if (!this.root.isConnected || this.root.offsetParent === null) return;
    const mr = this.measure.getBoundingClientRect();
    if (!mr.width) return;
    this.cw = mr.width / 40;
    const row = this.normal.lines[0]?.el;
    this.ch = (row && row.getBoundingClientRect().height) || parseFloat(getComputedStyle(this.viewport).lineHeight) || 17;
    const w = this.viewport.clientWidth - 8 - 4;
    const hgt = this.viewport.clientHeight - 8;
    const cols = Math.max(10, Math.floor(w / this.cw));
    const rows = Math.max(3, Math.floor(hgt / this.ch));
    if (cols !== this.cols || rows !== this.rows) {
      this.resize(cols, rows);
      this.onResize(cols, rows);
    }
  }

  resize(cols, rows) {
    for (const b of [this.normal, this.altb]) {
      if (rows > this.rows) {
        for (let i = this.rows; i < rows; i++) b.push(b.blank());
      } else if (rows < this.rows) {
        let excess = this.rows - rows;
        const isCur = b === this.buf;
        // drop blank lines below the cursor first
        while (excess > 0) {
          const last = b.lines[b.lines.length - 1];
          const lastY = this.rows - 1 - ((this.rows - rows) - excess);
          if (isCur && lastY <= this.y) break;
          if (last.chars.some(c => c !== ' ' && c !== '')) break;
          last.el.remove(); b.lines.pop(); excess--;
        }
        if (b.alt) { for (let i = 0; i < excess; i++) { const l = b.lines.shift(); l.el.remove(); } }
        if (isCur) this.y = Math.max(0, this.y - excess);
      }
    }
    this.cols = cols; this.rows = rows;
    for (const b of [this.normal, this.altb]) {
      for (let i = b.ybase; i < b.lines.length; i++) {
        const l = b.lines[i];
        while (l.chars.length < cols) { l.chars.push(' '); l.attrs.push(DEFAULT); }
        this.markDirty(l);
      }
    }
    this.top = 0; this.bottom = rows - 1;
    this.x = Math.min(this.x, cols - 1); this.y = Math.min(this.y, rows - 1);
    this.wrapPending = false;
  }

  // ---------------------------------------------------------------- render
  dirtyCursor() { const l = this.buf.line(this.y); if (l) this.markDirty(l); }

  render() {
    const curLine = this.buf.line(this.y);
    if (this.lastCursorLine && this.lastCursorLine !== curLine) this.markDirtyNoSched(this.lastCursorLine);
    if (curLine) this.markDirtyNoSched(curLine);
    this.lastCursorLine = curLine;
    for (const l of this.dirty) {
      if (!l.el.isConnected) continue;
      this.renderLine(l, l === curLine && this.modes.cursorVisible ? Math.min(this.x, this.cols - 1) : -1);
      l.dirty = false;
    }
    this.dirty.clear();
    if (this.stick) this.viewport.scrollTop = this.viewport.scrollHeight;
  }
  markDirtyNoSched(l) { l.dirty = true; this.dirty.add(l); }

  renderLine(l, cx) {
    const el = l.el;
    el.textContent = '';
    const n = Math.min(this.cols, l.chars.length);
    let run = '', ra = null;
    const flush = () => {
      if (!run) return;
      if (ra === DEFAULT) el.appendChild(document.createTextNode(run));
      else { const s = document.createElement('span'); s.style.cssText = cssOf(ra); s.textContent = run; el.appendChild(s); }
      run = '';
    };
    // trim trailing default blanks (keeps DOM small) unless cursor is there
    let end = n;
    while (end > 0 && l.chars[end - 1] === ' ' && l.attrs[end - 1] === DEFAULT && end - 1 !== cx) end--;
    for (let x = 0; x < end; x++) {
      const c = l.chars[x];
      if (c === '') continue;
      const a = l.attrs[x];
      if (x === cx) {
        flush();
        const s = document.createElement('span');
        s.className = 'cursor';
        if (a !== DEFAULT) s.style.cssText = cssOf(a);
        s.textContent = c;
        el.appendChild(s);
        ra = null;
        continue;
      }
      if (a !== ra) { flush(); ra = a; }
      run += c;
    }
    flush();
    if (cx >= end && cx >= 0) {
      const s = document.createElement('span'); s.className = 'cursor'; s.textContent = ' '; el.appendChild(s);
    }
  }

  // ---------------------------------------------------------------- parser
  writeBytes(bytes) { this.write(this.decoder.decode(bytes, { stream: true })); }

  write(s) {
    for (let i = 0; i < s.length; i++) {
      let cp = s.charCodeAt(i);
      if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < s.length) {
        const lo = s.charCodeAt(i + 1);
        if (lo >= 0xdc00 && lo <= 0xdfff) { cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00); i++; }
      }
      switch (this.state) {
        case 0: // ground
          if (cp === 0x1b) { this.state = 1; this.inter = ''; }
          else if (cp < 0x20 || cp === 0x7f) this.c0(cp);
          else this.print(cp);
          break;
        case 1: this.esc(cp); break;
        case 2: // CSI
          if (cp >= 0x30 && cp <= 0x3f) this.params += String.fromCharCode(cp);
          else if (cp >= 0x20 && cp <= 0x2f) this.inter += String.fromCharCode(cp);
          else if (cp >= 0x40 && cp <= 0x7e) { this.state = 0; this.csi(String.fromCharCode(cp)); }
          else if (cp === 0x1b) { this.state = 1; this.inter = ''; }
          else if (cp < 0x20) this.c0(cp);
          else this.state = 0;
          break;
        case 3: // OSC
          if (cp === 0x07) { this.state = 0; this.osc(this.str); }
          else if (cp === 0x1b) this.state = 4;
          else if (this.str.length < 100000) this.str += String.fromCodePoint(cp);
          break;
        case 4: // OSC, saw ESC
          this.state = 0;
          this.osc(this.str);
          if (cp !== 0x5c) { this.state = 1; this.esc(cp); }
          break;
        case 5: // DCS/APC/PM/SOS string: ignore until ST/BEL
          if (cp === 0x07) this.state = 0;
          else if (cp === 0x1b) this.state = 6;
          break;
        case 6: this.state = cp === 0x5c ? 0 : 5; break;
        case 7: // charset designation: consume one char
          if (this.inter === '(') this.g0gfx = cp === 0x30;
          this.state = 0;
          break;
      }
    }
    this.schedule();
  }

  esc(cp) {
    const c = String.fromCharCode(cp);
    this.state = 0;
    switch (c) {
      case '[': this.state = 2; this.params = ''; this.inter = ''; break;
      case ']': this.state = 3; this.str = ''; break;
      case 'P': case '_': case '^': case 'X': this.state = 5; break;
      case '(': case ')': case '*': case '+': this.inter = c; this.state = 7; break;
      case '7': this.saveCursor(); break;
      case '8': this.restoreCursor(); break;
      case 'D': this.lineFeed(); break;
      case 'E': this.x = 0; this.lineFeed(); break;
      case 'M': this.reverseIndex(); break;
      case 'c': this.fullReset(); break;
      case '=': this.modes.appKeypad = true; break;
      case '>': this.modes.appKeypad = false; break;
      case '\\': break;
      default:
        if (cp >= 0x20 && cp <= 0x2f) { this.inter += c; this.state = 1; }
    }
  }

  fullReset() {
    const cols = this.cols, rows = this.rows;
    this.reset();
    this.cols = cols; this.rows = rows;
    this.resize(cols, rows);
  }

  c0(cp) {
    switch (cp) {
      case 0x07: break;
      case 0x08: if (this.wrapPending) this.wrapPending = false; else if (this.x > 0) this.x--; break;
      case 0x09: { const nx = Math.min(this.cols - 1, (Math.floor(this.x / 8) + 1) * 8); this.x = nx; break; }
      case 0x0a: case 0x0b: case 0x0c: this.lineFeed(); break;
      case 0x0d: this.x = 0; this.wrapPending = false; break;
      case 0x0e: case 0x0f: break;
    }
  }

  curLine() {
    const l = this.buf.line(this.y);
    while (l.chars.length < this.cols) { l.chars.push(' '); l.attrs.push(DEFAULT); }
    return l;
  }

  print(cp) {
    let ch = String.fromCodePoint(cp);
    if (this.g0gfx && DEC_GFX[ch]) ch = DEC_GFX[ch];
    const w = wcwidth(cp);
    if (w === 0) {
      const x = this.wrapPending ? this.x : this.x - 1;
      if (x >= 0) { const l = this.curLine(); l.chars[x] += ch; this.markDirty(l); }
      return;
    }
    if (this.wrapPending) {
      if (this.modes.autowrap) { this.x = 0; this.lineFeed(); }
      this.wrapPending = false;
    }
    if (w === 2 && this.x >= this.cols - 1) {
      if (this.modes.autowrap) { const l = this.curLine(); l.chars[this.x] = ' '; this.markDirty(l); this.x = 0; this.lineFeed(); }
      else return;
    }
    const l = this.curLine();
    if (this.modes.insert) {
      l.chars.splice(this.x, 0, ...(w === 2 ? [' ', ' '] : [' ']));
      l.attrs.splice(this.x, 0, ...(w === 2 ? [DEFAULT, DEFAULT] : [DEFAULT]));
      l.chars.length = this.cols; l.attrs.length = this.cols;
    }
    // overwriting the 2nd half of a wide char: blank its first half
    if (l.chars[this.x] === '' && this.x > 0) l.chars[this.x - 1] = ' ';
    l.chars[this.x] = ch; l.attrs[this.x] = this.attr;
    if (w === 2) { l.chars[this.x + 1] = ''; l.attrs[this.x + 1] = this.attr; }
    this.markDirty(l);
    this.x += w;
    if (this.x >= this.cols) { this.x = this.cols - 1; this.wrapPending = true; }
  }

  lineFeed() {
    this.wrapPending = false;
    if (this.y === this.bottom) this.scrollUp(1, this.top, this.bottom);
    else if (this.y < this.rows - 1) this.y++;
  }

  reverseIndex() {
    this.wrapPending = false;
    if (this.y === this.top) this.scrollDown(1, this.top, this.bottom);
    else if (this.y > 0) this.y--;
  }

  scrollUp(n, top, bottom) {
    const b = this.buf;
    n = Math.min(n, bottom - top + 1);
    for (let k = 0; k < n; k++) {
      if (top === 0 && bottom === this.rows - 1 && !b.alt) {
        b.push(b.blank());
        if (b.lines.length > this.rows + this.scrollback) { const old = b.lines.shift(); old.el.remove(); }
      } else {
        const base = b.ybase;
        const [rm] = b.lines.splice(base + top, 1);
        rm.el.remove();
        const nl = b.blank();
        b.lines.splice(base + bottom, 0, nl);
        const ref = b.lines[base + bottom + 1];
        b.el.insertBefore(nl.el, ref ? ref.el : null);
        this.markDirty(nl);
      }
    }
  }

  scrollDown(n, top, bottom) {
    const b = this.buf;
    n = Math.min(n, bottom - top + 1);
    for (let k = 0; k < n; k++) {
      const base = b.ybase;
      const [rm] = b.lines.splice(base + bottom, 1);
      rm.el.remove();
      const nl = b.blank();
      b.lines.splice(base + top, 0, nl);
      const ref = b.lines[base + top + 1];
      b.el.insertBefore(nl.el, ref ? ref.el : null);
      this.markDirty(nl);
    }
  }

  eraseLine(l, from, to) {
    while (l.chars.length < this.cols) { l.chars.push(' '); l.attrs.push(DEFAULT); }
    const a = this.eraseAttr();
    for (let x = Math.max(0, from); x < Math.min(to, l.chars.length); x++) { l.chars[x] = ' '; l.attrs[x] = a; }
    this.markDirty(l);
  }

  saveCursor() { this.saved = { x: this.x, y: this.y, attr: this.attr, wrap: this.wrapPending, origin: this.modes.origin, gfx: this.g0gfx }; }
  restoreCursor() {
    const s = this.saved || { x: 0, y: 0, attr: DEFAULT, wrap: false, origin: false, gfx: false };
    this.x = Math.min(s.x, this.cols - 1); this.y = Math.min(s.y, this.rows - 1); this.attr = s.attr;
    this.wrapPending = s.wrap; this.modes.origin = s.origin; this.g0gfx = s.gfx;
  }

  setAlt(on, saveRestore) {
    if (on === (this.buf === this.altb)) return;
    if (on) {
      if (saveRestore) this.saveCursor();
      this.buf = this.altb;
      for (let y = 0; y < this.rows; y++) this.eraseLine(this.altb.line(y), 0, this.cols);
      this.normal.el.classList.add('hidden');
      this.altb.el.classList.remove('hidden');
    } else {
      this.buf = this.normal;
      this.altb.el.classList.add('hidden');
      this.normal.el.classList.remove('hidden');
      if (saveRestore) this.restoreCursor();
      for (let y = 0; y < this.rows; y++) this.markDirty(this.normal.line(y));
    }
    this.top = 0; this.bottom = this.rows - 1;
    this.stick = true;
  }

  setMode(priv, n, on) {
    if (!priv) {
      if (n === 4) this.modes.insert = on;
      return;
    }
    switch (n) {
      case 1: this.modes.appCursor = on; break;
      case 6: this.modes.origin = on; this.x = 0; this.y = on ? this.top : 0; break;
      case 7: this.modes.autowrap = on; break;
      case 25: this.modes.cursorVisible = on; this.dirtyCursor(); break;
      case 47: case 1047: this.setAlt(on, false); break;
      case 1049: this.setAlt(on, true); break;
      case 1000: case 1002: case 1003: this.modes.mouse = on ? n : 0; break;
      case 1006: this.modes.mouseSgr = on; break;
      case 1004: this.modes.focus = on; break;
      case 2004: this.modes.bracketed = on; break;
    }
  }

  modeState(priv, n) {
    if (!priv) return n === 4 ? (this.modes.insert ? 1 : 2) : 0;
    const m = { 1: this.modes.appCursor, 6: this.modes.origin, 7: this.modes.autowrap, 25: this.modes.cursorVisible,
      1049: this.buf === this.altb, 1047: this.buf === this.altb, 47: this.buf === this.altb, 1004: this.modes.focus,
      2004: this.modes.bracketed, 1006: this.modes.mouseSgr, 1000: this.modes.mouse === 1000, 1002: this.modes.mouse === 1002, 1003: this.modes.mouse === 1003 };
    if (n in m) return m[n] ? 1 : 2;
    return 0;
  }

  csi(final) {
    let p = this.params;
    let prefix = '';
    if (p && '<=>?'.includes(p[0])) { prefix = p[0]; p = p.slice(1); }
    const parts = p === '' ? [] : p.split(';');
    const sub = parts.map(x => x.split(':').map(y => (y === '' ? NaN : parseInt(y, 10))));
    const P = (i, d) => { const v = sub[i] ? sub[i][0] : NaN; return isNaN(v) || v === 0 ? d : v; };
    const P0 = (i) => { const v = sub[i] ? sub[i][0] : NaN; return isNaN(v) ? 0 : v; };
    const inter = this.inter;
    if (inter === ' ' && final === 'q') return; // cursor style
    if (inter === '!' && final === 'p') { this.softReset(); return; }
    if (inter === '$' && final === 'p') { // DECRQM
      const n = P0(0);
      this.onData(`\x1b[${prefix === '?' ? '?' : ''}${n};${this.modeState(prefix === '?', n)}$y`);
      return;
    }
    if (inter) return;
    switch (final) {
      case '@': { const l = this.curLine(); const n = Math.min(P(0, 1), this.cols - this.x); const a = this.eraseAttr();
        l.chars.splice(this.x, 0, ...Array(n).fill(' ')); l.attrs.splice(this.x, 0, ...Array(n).fill(a));
        l.chars.length = this.cols; l.attrs.length = this.cols; this.markDirty(l); break; }
      case 'A': this.y = Math.max(this.y < this.top ? 0 : this.top, this.y - P(0, 1)); this.wrapPending = false; break;
      case 'B': this.y = Math.min(this.y > this.bottom ? this.rows - 1 : this.bottom, this.y + P(0, 1)); this.wrapPending = false; break;
      case 'C': this.x = Math.min(this.cols - 1, this.x + P(0, 1)); this.wrapPending = false; break;
      case 'D': this.x = Math.max(0, (this.wrapPending ? this.x : this.x) - P(0, 1)); this.wrapPending = false; break;
      case 'E': this.x = 0; this.y = Math.min(this.bottom, this.y + P(0, 1)); this.wrapPending = false; break;
      case 'F': this.x = 0; this.y = Math.max(this.top, this.y - P(0, 1)); this.wrapPending = false; break;
      case 'G': case '`': this.x = Math.min(this.cols - 1, P(0, 1) - 1); this.wrapPending = false; break;
      case 'H': case 'f': {
        const off = this.modes.origin ? this.top : 0;
        this.y = Math.min(this.rows - 1, P(0, 1) - 1 + off); this.x = Math.min(this.cols - 1, P(1, 1) - 1); this.wrapPending = false; break;
      }
      case 'I': for (let i = 0; i < P(0, 1); i++) this.x = Math.min(this.cols - 1, (Math.floor(this.x / 8) + 1) * 8); break;
      case 'Z': for (let i = 0; i < P(0, 1); i++) this.x = Math.max(0, (Math.ceil(this.x / 8) - 1) * 8); break;
      case 'J': {
        const m = P0(0);
        if (m === 0) { this.eraseLine(this.curLine(), this.x, this.cols); for (let y = this.y + 1; y < this.rows; y++) this.eraseLine(this.buf.line(y), 0, this.cols); }
        else if (m === 1) { for (let y = 0; y < this.y; y++) this.eraseLine(this.buf.line(y), 0, this.cols); this.eraseLine(this.curLine(), 0, this.x + 1); }
        else if (m === 2) { for (let y = 0; y < this.rows; y++) this.eraseLine(this.buf.line(y), 0, this.cols); }
        else if (m === 3) { if (!this.buf.alt) this.clearScrollback(); }
        break;
      }
      case 'K': {
        const m = P0(0), l = this.curLine();
        if (m === 0) this.eraseLine(l, this.x, this.cols); else if (m === 1) this.eraseLine(l, 0, this.x + 1); else this.eraseLine(l, 0, this.cols);
        break;
      }
      case 'L': if (this.y >= this.top && this.y <= this.bottom) this.scrollDown(P(0, 1), this.y, this.bottom); this.x = 0; break;
      case 'M': if (this.y >= this.top && this.y <= this.bottom) this.scrollUp(P(0, 1), this.y, this.bottom); this.x = 0; break;
      case 'P': { const l = this.curLine(); const n = Math.min(P(0, 1), this.cols - this.x); const a = this.eraseAttr();
        l.chars.splice(this.x, n); l.attrs.splice(this.x, n);
        while (l.chars.length < this.cols) { l.chars.push(' '); l.attrs.push(a); } this.markDirty(l); break; }
      case 'S': this.scrollUp(P(0, 1), this.top, this.bottom); break;
      case 'T': this.scrollDown(P(0, 1), this.top, this.bottom); break;
      case 'X': this.eraseLine(this.curLine(), this.x, this.x + P(0, 1)); break;
      case 'b': { const l = this.curLine(); const prev = this.x > 0 ? l.chars[this.x - 1] : ' ';
        for (let i = 0; i < P(0, 1); i++) this.print(prev.codePointAt(0) || 32); break; }
      case 'c':
        if (prefix === '>') this.onData('\x1b[>0;276;0c');
        else if (!prefix) this.onData('\x1b[?62;22c');
        break;
      case 'd': this.y = Math.min(this.rows - 1, P(0, 1) - 1 + (this.modes.origin ? this.top : 0)); this.wrapPending = false; break;
      case 'e': this.y = Math.min(this.rows - 1, this.y + P(0, 1)); this.wrapPending = false; break;
      case 'a': this.x = Math.min(this.cols - 1, this.x + P(0, 1)); this.wrapPending = false; break;
      case 'h': case 'l': for (const s of sub) this.setMode(prefix === '?', s[0], final === 'h'); break;
      case 'm': if (!prefix) this.sgr(sub); break;
      case 'n':
        if (P0(0) === 5) this.onData('\x1b[0n');
        else if (P0(0) === 6) this.onData(`\x1b[${prefix === '?' ? '?' : ''}${this.y + 1 - (this.modes.origin ? this.top : 0)};${this.x + 1}R`);
        break;
      case 'r':
        if (!prefix) {
          const t = P(0, 1) - 1, b = P(1, this.rows) - 1;
          if (t < b && b < this.rows) { this.top = t; this.bottom = b; }
          else { this.top = 0; this.bottom = this.rows - 1; }
          this.x = 0; this.y = this.modes.origin ? this.top : 0; this.wrapPending = false;
        }
        break;
      case 's': if (!prefix) this.saveCursor(); break;
      case 'u': if (!prefix) this.restoreCursor(); break;
      case 't': break;
      case 'q': if (prefix === '>') this.onData('\x1bP>|agentdesk(1.0)\x1b\\'); break;
    }
  }

  softReset() {
    this.attr = DEFAULT; this.top = 0; this.bottom = this.rows - 1;
    Object.assign(this.modes, { appCursor: false, autowrap: true, cursorVisible: true, insert: false, origin: false });
  }

  sgr(sub) {
    if (sub.length === 0) sub = [[0]];
    let { fg, bg, flags } = this.attr;
    for (let i = 0; i < sub.length; i++) {
      const s = sub[i];
      const n = isNaN(s[0]) ? 0 : s[0];
      const ext = () => { // 38/48 color: either sub-params (38:2::r:g:b) or following params
        if (s.length > 1) {
          if (s[1] === 5) return s[2] | 0;
          if (s[1] === 2) { const v = s.length >= 6 ? s.slice(3, 6) : s.slice(2, 5); return '#' + v.map(x => ((x | 0) & 255).toString(16).padStart(2, '0')).join(''); }
          return -1;
        }
        const mode = sub[i + 1] && sub[i + 1][0];
        if (mode === 5) { const c = sub[i + 2] ? sub[i + 2][0] | 0 : 0; i += 2; return c; }
        if (mode === 2) { const v = [sub[i + 2], sub[i + 3], sub[i + 4]].map(x => ((x ? x[0] : 0) | 0) & 255); i += 4; return '#' + v.map(x => x.toString(16).padStart(2, '0')).join(''); }
        return -1;
      };
      if (n === 0) { fg = -1; bg = -1; flags = 0; }
      else if (n === 1) flags |= BOLD;
      else if (n === 2) flags |= DIM;
      else if (n === 3) flags |= ITALIC;
      else if (n === 4) { if (s.length > 1 && s[1] === 0) flags &= ~UNDER; else flags |= UNDER; }
      else if (n === 7) flags |= INVERSE;
      else if (n === 8) flags |= HIDDEN;
      else if (n === 9) flags |= STRIKE;
      else if (n === 21) flags |= UNDER;
      else if (n === 22) flags &= ~(BOLD | DIM);
      else if (n === 23) flags &= ~ITALIC;
      else if (n === 24) flags &= ~UNDER;
      else if (n === 27) flags &= ~INVERSE;
      else if (n === 28) flags &= ~HIDDEN;
      else if (n === 29) flags &= ~STRIKE;
      else if (n >= 30 && n <= 37) fg = n - 30;
      else if (n === 38) fg = ext();
      else if (n === 39) fg = -1;
      else if (n >= 40 && n <= 47) bg = n - 40;
      else if (n === 48) bg = ext();
      else if (n === 49) bg = -1;
      else if (n >= 90 && n <= 97) fg = n - 90 + 8;
      else if (n >= 100 && n <= 107) bg = n - 100 + 8;
    }
    if (fg !== this.attr.fg || bg !== this.attr.bg || flags !== this.attr.flags) {
      this.attr = (fg === -1 && bg === -1 && flags === 0) ? DEFAULT : mkAttr(fg, bg, flags);
    }
  }

  osc(str) {
    const i = str.indexOf(';');
    const code = i < 0 ? str : str.slice(0, i);
    const arg = i < 0 ? '' : str.slice(i + 1);
    if ((code === '10' || code === '11') && arg === '?') {
      const c = code === '10' ? 'd8d8/d8d8/d8d8' : '1818/1919/1b1b';
      this.onData(`\x1b]${code};rgb:${c}\x1b\\`);
    } else if (code === '0' || code === '2') {
      this.title = arg;
    }
  }

  dispose() { this.ro.disconnect(); this.root.remove(); }
}

// ==================================================================== panel

export class TermPanel {
  constructor() {
    this.tabsEl = document.getElementById('termtabs');
    this.bodyEl = document.getElementById('termbody');
    this.items = new Map();
    this.active = null;
    this.waiters = new Map();
    const actions = document.getElementById('termactions');
    actions.append(
      h('button', { class: 'iconbtn', title: 'New terminal', onclick: guard(() => this.newShell()) }, icon('plus')),
      h('button', { class: 'iconbtn agentbtn', title: 'New agent terminal in this folder (Settings → Agent terminal command)', onclick: guard(() => this.newAgent()) }, icon('plus', 12), h('b', null, 'A')),
      h('button', { class: 'iconbtn', title: 'Kill process', onclick: guard(() => this.active && this.kill(this.active)) }, icon('stop')),
      h('button', { class: 'iconbtn', title: 'Hide panel (Ctrl+`)', onclick: () => app.toggleBottom(false) }, icon('chevronDown')),
    );
  }

  size() {
    const t = this.active && this.items.get(this.active)?.term;
    if (t) return { cols: t.cols, rows: t.rows };
    const w = this.bodyEl.clientWidth || 900, hh = this.bodyEl.clientHeight || 280;
    return { cols: Math.max(40, Math.floor((w - 20) / 7.8)), rows: Math.max(8, Math.floor((hh - 30) / 17)) };
  }

  async load() {
    const list = await api('/api/terms');
    for (const t of list) await this.add(t, false);
  }

  async add(info, show = true) {
    if (this.items.has(info.id)) { if (show) this.show(info.id); return this.items.get(info.id); }
    const wrap = h('div', { class: 'termwrap' });
    const infoBar = h('div', { class: 'term-info' });
    wrap.appendChild(infoBar);
    this.bodyEl.appendChild(wrap);
    const it = { info, wrap, infoBar, ready: false, pending: [], end: 0 };
    const resize = (cols, rows) => {
      clearTimeout(it.rt);
      it.rt = setTimeout(() => api('/api/term/resize', { id: info.id, cols, rows }).catch(() => {}), 120);
    };
    it.term = new Terminal(wrap, {
      onData: (d) => { if (it.info.running !== false) api('/api/term/input', { id: info.id, data: d }).catch(() => {}); },
      onResize: resize,
    });
    it.tab = h('div', { class: 'ttab', title: info.command || info.title, onclick: () => this.show(info.id),
      onauxclick: (e) => { if (e.button === 1) this.close(info.id); } },
    h('span', { class: 'dot' }), h('span', null, info.title),
    h('button', { class: 'x', title: 'Close', onclick: (e) => { e.stopPropagation(); this.close(info.id); } }, '×'));
    this.tabsEl.appendChild(it.tab);
    this.items.set(info.id, it);
    this.renderInfo(it);
    if (show) { app.toggleBottom(true); this.show(info.id); }
    // load existing output, then replay events that arrived meanwhile
    try {
      const buf = await api(`/api/term/buffer?id=${encodeURIComponent(info.id)}`);
      it.term.writeBytes(b64ToBytes(buf.data));
      it.end = buf.end;
      it.info = buf.info;
    } catch { /* terminal may already be gone */ }
    it.ready = true;
    for (const ev of it.pending) this.output(ev);
    it.pending = [];
    this.renderInfo(it);
    this.updateStatus(it);
    app.updateStatusbar && app.updateStatusbar();
    return it;
  }

  renderInfo(it) {
    const i = it.info;
    clear(it.infoBar).append(
      h('span', null, i.kind || ''),
      h('span', { class: 'cmd', title: i.command }, i.command || ''),
      i.session ? h('a', { href: '#', onclick: (e) => { e.preventDefault(); app.openSession(i.session); } }, `session round ${i.round}`) : null,
      h('span', { class: 'grow' }),
      i.running === false ? h('span', null, `exited with code ${i.exitCode}`) : h('span', null, `pid ${i.pid || ''}`),
    );
  }

  updateStatus(it) {
    const dot = it.tab.querySelector('.dot');
    dot.className = 'dot' + (it.info.running === false ? (it.info.exitCode === 0 ? ' exited' : ' failed') : '');
  }

  output(ev) {
    const it = this.items.get(ev.id);
    if (!it) return;
    if (!it.ready) { it.pending.push(ev); return; }
    let bytes = b64ToBytes(ev.data);
    const endOfChunk = ev.seq + bytes.length;
    if (endOfChunk <= it.end) return;
    if (ev.seq < it.end) bytes = bytes.subarray(it.end - ev.seq);
    it.end = endOfChunk;
    it.term.writeBytes(bytes);
  }

  exited(ev) {
    const it = this.items.get(ev.id);
    if (it) {
      it.info.running = false; it.info.exitCode = ev.code;
      it.term.write(`\r\n\x1b[90m[process exited with code ${ev.code}]\x1b[0m\r\n`);
      this.renderInfo(it); this.updateStatus(it);
    }
    const ws = this.waiters.get(ev.id) || [];
    this.waiters.delete(ev.id);
    ws.forEach(r => r(ev.code));
    app.updateStatusbar && app.updateStatusbar();
  }

  waitExit(id) {
    const it = this.items.get(id);
    if (it && it.info.running === false) return Promise.resolve(it.info.exitCode);
    return new Promise(res => { const a = this.waiters.get(id) || []; a.push(res); this.waiters.set(id, a); });
  }

  show(id) {
    const it = this.items.get(id);
    if (!it) return;
    for (const [k, v] of this.items) { v.wrap.classList.toggle('active', k === id); v.tab.classList.toggle('active', k === id); }
    this.active = id;
    app.toggleBottom(true);
    requestAnimationFrame(() => { it.term.fit(); it.term.scrollToBottom(); it.term.focus(); });
    it.tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  async newShell() {
    const { cols, rows } = this.size();
    const info = await api('/api/term/new', { cols, rows });
    await this.add(info, true);
  }

  async newAgent() {
    const { cols, rows } = this.size();
    const info = await api('/api/term/agent', { cols, rows });
    await this.add(info, true);
  }

  async kill(id) { await api('/api/term/kill', { id }); }

  async close(id) {
    const it = this.items.get(id);
    if (!it) return;
    if (it.info.running !== false && it.info.kind === 'agent') {
      if (!await confirmDlg('Close terminal', 'The agent is still running. Kill it and close the terminal?', { okLabel: 'Kill & close', danger: true })) return;
    }
    await api('/api/term/close', { id }).catch(() => {});
    this.removeLocal(id);
  }

  removeLocal(id) {
    const it = this.items.get(id);
    if (!it) return;
    it.term.dispose(); it.wrap.remove(); it.tab.remove();
    this.items.delete(id);
    if (this.active === id) {
      this.active = null;
      const last = [...this.items.keys()].pop();
      if (last) this.show(last);
    }
    app.updateStatusbar && app.updateStatusbar();
  }

  runningCount() { return [...this.items.values()].filter(i => i.info.running !== false).length; }

  refit() { const it = this.active && this.items.get(this.active); if (it) it.term.fit(); }
}

export function termToast(info) {
  toast(`Started: ${info.title}`, 'ok', 2500);
  S.lastTerm = info.id;
}
