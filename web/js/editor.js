// Text editor: textarea + line-number gutter + review comments, a syntax-highlight
// layer rendered behind a transparent textarea, and a small vim-style modal layer.

import { icon } from './icons.js';
import { h, api, S, app, toast, guard, clear, promptDlg, confirmDlg } from './util.js';
import { renderComment, addCommentFlow, commentsFor, commentNav } from './review.js';
import { langFor, tokenize, initialState } from './highlight.js';

// vim-style register shared by all editors
const REG = { text: '', linewise: false };
const HL_MAX = 1_500_000;

export class FileEditor {
  constructor(path) {
    this.path = path;
    this.dirty = false;
    this.mtime = 0;
    this.lineCount = 0;
    this.lang = langFor(path);
    this.hlOn = false;
    this.lines = [''];
    this.states = [initialState()];
    this.prevValue = '';
    this.vimOn = S.settings?.merged?.vimMode !== false;
    this.mode = 'insert';
    this.pending = '';
    this.el = h('div', { class: this.lang ? `editor lang-${this.lang}` : 'editor' }); // lang-*: per-language palette
    this.modeEl = h('span', { class: 'vim-mode', title: 'Vim keys — Esc: normal mode · i/a/o: insert · dd yy y$ D x p P u · V: select lines (↑/↓ extend, d/y)' });
    this.bannerEl = h('div');
    this.conflictEl = h('div');
    this.conflicted = false;
    this.saveBtn = h('button', { class: 'btn small', disabled: true, onclick: guard(() => this.save()), title: 'Save (Ctrl/Cmd+S)' }, 'Save');
    this.sideToggle = h('button', { class: 'btn small', title: 'Comments in this file', onclick: () => this.toggleSide() }, icon('review', 14), h('span', null, '0'));
    this.nav = commentNav((d) => this.gotoComment(d), { showCount: false }); // the comments toggle next to it shows the count
    const toolbar = h('div', { class: 'toolbar' },
      h('span', { class: 'path grow', title: path }, path),
      this.modeEl,
      h('button', { class: 'btn small', title: 'Add a review comment on the current line/selection (Ctrl/Cmd+Shift+M)', onclick: () => this.commentSelection() }, icon('commentPlus', 14), 'Comment'),
      h('button', { class: 'btn small', title: 'Show changes in this file', onclick: () => app.openDiff({ mode: 'auto', path: this.path }) }, 'Diff'),
      h('button', { class: 'btn small', title: 'Go to line (Ctrl/Cmd+G)', onclick: () => this.gotoPrompt() }, 'Go to…'),
      h('button', { class: 'btn small', title: 'Reload from disk', onclick: guard(() => this.reload(true)) }, icon('refresh')),
      this.sideToggle, this.nav.el, this.saveBtn);
    this.gutterLines = h('pre', { class: 'ed-lines' });
    this.markers = h('div');
    this.plus = h('div', { class: 'hover-plus' }, '+');
    this.gutterInner = h('div', { class: 'ed-gutter-inner' }, this.gutterLines, this.markers, this.plus);
    this.gutter = h('div', { class: 'ed-gutter', title: 'Click a line number to comment' }, this.gutterInner);
    this.ta = h('textarea', { class: 'ed-text', spellcheck: 'false', wrap: 'off', autocomplete: 'off', autocapitalize: 'off' });
    this.hl = h('div', { class: 'ed-hl', style: { display: 'none' } });
    this.code = h('div', { class: 'ed-code-inner' });
    this.area = h('div', { class: 'ed-area' }, h('div', { class: 'ed-code' }, this.code), this.ta);
    this.body = h('div', { class: 'ed-body' }, this.gutter, this.hl, this.area);
    this.side = h('div', { class: 'ed-side hidden' });
    this.el.append(toolbar, this.conflictEl, this.bannerEl, h('div', { class: 'ed-main' }, this.body, this.side));
    this.bind();
    this.setMode('insert');
  }

  bind() {
    this.ta.addEventListener('scroll', () => { this.syncScroll(); this.scheduleRender(); });
    this.ta.addEventListener('input', () => {
      this.setDirty(true);
      const n = countLines(this.ta.value);
      if (n !== this.lineCount) this.updateGutter();
      this.onTextChanged();
      this.scheduleConflictCheck();
      app.onFileEdited && app.onFileEdited(this.path, this);
    });
    this.ta.addEventListener('mousedown', () => { if (this.mode === 'vline') this.setMode('normal'); });
    // In NORMAL / V-LINE mode only vim commands, paste and undo/redo may change the text
    // (blocks IME, dictation and other synthetic typing).
    this.ta.addEventListener('beforeinput', (e) => {
      if (!this.vimOn || this.mode === 'insert' || this.internalEdit) return;
      if (/^(history|insertFromPaste|insertFromDrop)/.test(e.inputType)) return;
      e.preventDefault();
    });
    new ResizeObserver(() => this.scheduleRender()).observe(this.area);
    this.ta.addEventListener('keydown', (e) => {
      if (this.vimKey(e)) return;
      const mod = e.ctrlKey || e.metaKey;
      if (e.key === 'Tab' && !mod) {
        e.preventDefault();
        if (!e.shiftKey) document.execCommand('insertText', false, this.indentUnit());
      } else if (e.key === 'Enter' && !mod && !e.shiftKey && !e.altKey) {
        // keep indentation of the current line
        const v = this.ta.value, pos = this.ta.selectionStart;
        const ls = v.lastIndexOf('\n', pos - 1) + 1;
        const indent = /^[ \t]*/.exec(v.slice(ls, pos))[0];
        if (indent) { e.preventDefault(); document.execCommand('insertText', false, '\n' + indent); }
      }
    });
    this.gutter.addEventListener('mousemove', (e) => {
      const line = this.lineFromY(e.clientY);
      if (line < 1 || line > this.lineCount) { this.plus.style.display = 'none'; return; }
      this.plus.style.display = 'block';
      this.plus.style.top = (this.padTop() + (line - 1) * this.lh()) + 'px';
    });
    this.gutter.addEventListener('mouseleave', () => { this.plus.style.display = 'none'; });
    this.gutter.addEventListener('click', (e) => {
      if (e.target.closest('.ed-marker')) return;
      const line = this.lineFromY(e.clientY);
      if (line >= 1 && line <= this.lineCount) this.commentLines(line, line);
    });
  }

  indentUnit() {
    const m = /^( +|\t)\S/m.exec(this.ta.value);
    if (m && m[1] === '\t') return '\t';
    if (m && m[1].length <= 8) return ' '.repeat(Math.min(m[1].length, 4)) === m[1] ? m[1] : (m[1].length % 2 === 0 ? '  ' : '    ');
    return '    ';
  }

  lh() { return parseFloat(getComputedStyle(this.ta).lineHeight) || 19; }
  padTop() { return parseFloat(getComputedStyle(this.ta).paddingTop) || 8; }
  lineFromY(clientY) {
    const r = this.gutter.getBoundingClientRect();
    return Math.floor((clientY - r.top + this.ta.scrollTop - this.padTop()) / this.lh()) + 1;
  }
  syncScroll() {
    this.gutterInner.style.transform = `translateY(${-this.ta.scrollTop}px)`;
    this.hl.style.transform = `translateY(${-this.ta.scrollTop}px)`;
  }

  // ---------------------------------------------------------------- syntax highlight layer
  setupHighlight() {
    // files without a known language still get the overlay while they contain conflict markers (red marker lines)
    const markers = !this.lang && countConflictBlocks(this.ta.value) > 0;
    this.hlOn = (!!this.lang && S.settings?.merged?.syntaxHighlight !== false || markers) && this.ta.value.length < HL_MAX;
    this.ta.classList.toggle('hl-on', this.hlOn);
    this.code.style.display = this.hlOn ? '' : 'none';
    this.prevValue = this.ta.value;
    this.lines = this.ta.value.split('\n');
    this.states = [initialState()];
    this.scheduleRender();
  }

  onTextChanged() {
    if (!this.hlOn) return;
    const v = this.ta.value, old = this.prevValue;
    const max = Math.min(v.length, old.length);
    let p = 0;
    while (p < max && v.charCodeAt(p) === old.charCodeAt(p)) p++;
    const line = countLines(v.slice(0, p)) - 1;
    if (this.states.length > line + 1) this.states.length = line + 1;
    this.prevValue = v;
    this.lines = v.split('\n');
    this.scheduleRender();
  }

  scheduleRender() {
    if (!this.hlOn || this.raf) return;
    this.raf = requestAnimationFrame(() => { this.raf = 0; this.renderCode(); });
  }

  renderCode() {
    const lh = this.lh(), top = this.ta.scrollTop;
    const rows = Math.ceil((this.ta.clientHeight || 800) / lh);
    const first = Math.max(0, Math.floor((top - this.padTop()) / lh) - 2);
    const last = Math.min(this.lines.length - 1, first + rows + 4);
    while (this.lang && this.states.length <= last) {
      const k = this.states.length - 1;
      this.states.push(tokenize(this.lang, this.lines[k], this.states[k]).state);
    }
    const frag = document.createDocumentFragment();
    for (let i = first; i <= last; i++) {
      const row = document.createElement('div');
      row.className = CONFLICT_LINE.test(this.lines[i]) ? 'cl conflict-mark' : 'cl';
      if (!this.lang) { row.textContent = this.lines[i]; frag.appendChild(row); continue; }
      for (const [t, text] of tokenize(this.lang, this.lines[i], this.states[i]).tokens) {
        if (!t) { row.appendChild(document.createTextNode(text)); continue; }
        const sp = document.createElement('span');
        sp.className = 't-' + t;
        sp.textContent = text;
        row.appendChild(sp);
      }
      frag.appendChild(row);
    }
    this.code.replaceChildren(frag);
    this.code.style.transform = `translate(${-this.ta.scrollLeft}px, ${first * lh - top}px)`;
  }

  // ---------------------------------------------------------------- vim-lite
  setMode(m) {
    this.mode = m;
    this.pending = '';
    this.modeEl.style.display = this.vimOn ? '' : 'none';
    this.modeEl.textContent = { insert: 'INSERT', normal: 'NORMAL', vline: 'V-LINE' }[m];
    this.modeEl.className = `vim-mode ${m}`;
    this.ta.classList.toggle('vim-normal', this.vimOn && m !== 'insert');
  }

  showPending() { this.modeEl.textContent = `NORMAL ${this.pending}`; }

  lineIndex(pos) { return countLines(this.ta.value.slice(0, pos)) - 1; }
  lineStart0(i) { return this.lineOffset(i + 1); }
  lineEndAt(pos) { const v = this.ta.value; const e = v.indexOf('\n', pos); return e < 0 ? v.length : e; }
  lineStartAt(pos) { return this.ta.value.lastIndexOf('\n', pos - 1) + 1; }
  firstNonBlank(i) { const s = this.lineStart0(i); const e = this.lineEndAt(s); const m = /^[ \t]*/.exec(this.ta.value.slice(s, e)); return s + m[0].length; }
  cursor(p) { this.ta.setSelectionRange(p, p); this.ensureVisible(this.lineIndex(p)); }

  ensureVisible(line) {
    const lh = this.lh(), y = this.padTop() + line * lh;
    if (y < this.ta.scrollTop) this.ta.scrollTop = y - lh;
    else if (y + lh > this.ta.scrollTop + this.ta.clientHeight) this.ta.scrollTop = y + 2 * lh - this.ta.clientHeight;
  }

  replaceRange(a, b, text) {
    this.ta.focus({ preventScroll: true });
    this.ta.setSelectionRange(a, b);
    this.internalEdit = true;
    try {
      if (text) document.execCommand('insertText', false, text);
      else if (a !== b) document.execCommand('delete');
    } finally { this.internalEdit = false; }
  }

  setReg(text, linewise) {
    REG.text = text;
    REG.linewise = linewise;
    if (navigator.clipboard) navigator.clipboard.writeText(linewise ? text + '\n' : text).catch(() => {});
  }

  /** Delete whole lines a..b (0-based, inclusive) into the register. */
  deleteLines(a, b) {
    const v = this.ta.value;
    const total = countLines(v);
    const lines = v.split('\n').slice(a, b + 1).join('\n');
    this.setReg(lines, true);
    let start = this.lineStart0(a);
    let end = b + 1 < total ? this.lineStart0(b + 1) : v.length;
    if (b + 1 >= total && a > 0) start -= 1; // last line: remove the preceding newline instead
    this.replaceRange(start, end, '');
    const nl = Math.min(a, countLines(this.ta.value) - 1);
    this.cursor(this.firstNonBlank(nl));
  }

  yankLines(a, b) {
    this.setReg(this.ta.value.split('\n').slice(a, b + 1).join('\n'), true);
    toast(`Yanked ${b - a + 1} line(s)`, 'ok', 1200);
  }

  paste(after) {
    if (!REG.text && !REG.linewise) return;
    const pos = this.ta.selectionStart;
    if (REG.linewise) {
      if (after) {
        const at = this.lineEndAt(pos);
        this.replaceRange(at, at, '\n' + REG.text);
        this.cursor(at + 1);
      } else {
        const at = this.lineStartAt(pos);
        this.replaceRange(at, at, REG.text + '\n');
        this.cursor(at);
      }
    } else {
      const le = this.lineEndAt(pos);
      const at = after ? Math.min(pos + 1, le) : pos;
      this.replaceRange(at, at, REG.text);
      this.cursor(at + Math.max(0, REG.text.length - 1));
    }
  }

  moveVert(d) {
    const pos = this.ta.selectionStart;
    const col = pos - this.lineStartAt(pos);
    const line = Math.max(0, Math.min(this.lineCount - 1, this.lineIndex(pos) + d));
    const s = this.lineStart0(line);
    this.cursor(Math.min(s + col, this.lineEndAt(s)));
  }

  selectVline() {
    const a = Math.min(this.vAnchor, this.vHead), b = Math.max(this.vAnchor, this.vHead);
    const start = this.lineStart0(a);
    const end = b + 1 < this.lineCount ? this.lineStart0(b + 1) : this.ta.value.length;
    this.ta.setSelectionRange(start, end, this.vHead >= this.vAnchor ? 'forward' : 'backward');
    this.ensureVisible(this.vHead);
  }

  /** Returns true when the key was consumed by the vim layer. */
  vimKey(e) {
    if (!this.vimOn || e.isComposing) return false;
    const k = e.key;
    if (this.mode === 'insert') {
      if (k === 'Escape' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        const p = this.ta.selectionStart;
        if (p > this.lineStartAt(p)) this.ta.setSelectionRange(p - 1, p - 1);
        this.setMode('normal');
        return true;
      }
      return false;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return false; // app shortcuts, copy/paste, …
    // normalise shifted letters (some keyboards / automation report "v" + Shift instead of "V")
    let k2 = k;
    if (k.length === 1 && /[a-z]/i.test(k)) k2 = e.shiftKey ? k.toUpperCase() : k.toLowerCase();
    return this.vimNormalKey(e, k2);
  }

  vimNormalKey(e, k) {
    const done = () => { e.preventDefault(); return true; };
    const pos = this.ta.selectionStart;
    const cur = this.lineIndex(pos);

    if (this.mode === 'vline') {
      const a = Math.min(this.vAnchor, this.vHead), b = Math.max(this.vAnchor, this.vHead);
      if (k === 'ArrowDown' || k === 'j') { this.vHead = Math.min(this.lineCount - 1, this.vHead + 1); this.selectVline(); return done(); }
      if (k === 'ArrowUp' || k === 'k') { this.vHead = Math.max(0, this.vHead - 1); this.selectVline(); return done(); }
      if (k === 'd' || k === 'x' || k === 'Delete' || k === 'Backspace') { this.setMode('normal'); this.deleteLines(a, b); return done(); }
      if (k === 'y') { this.yankLines(a, b); this.setMode('normal'); this.cursor(this.firstNonBlank(a)); return done(); }
      if (k === 'Escape' || k === 'V') { this.setMode('normal'); this.cursor(this.firstNonBlank(this.vHead)); return done(); }
      if (k.length === 1 || k === 'Enter' || k === 'Tab') return done();
      return false;
    }

    // normal mode
    if (this.pending) {
      const p = this.pending;
      this.setMode('normal');
      if (p === 'd' && k === 'd') this.deleteLines(cur, cur);
      else if (p === 'd' && k === '$') { const le = this.lineEndAt(pos); this.setReg(this.ta.value.slice(pos, le), false); this.replaceRange(pos, le, ''); }
      else if (p === 'y' && k === 'y') this.yankLines(cur, cur);
      else if (p === 'y' && k === '$') { this.setReg(this.ta.value.slice(pos, this.lineEndAt(pos)), false); toast('Yanked to end of line', 'ok', 1200); }
      return done();
    }
    switch (k) {
      case 'Escape': this.setMode('normal'); return done();
      case 'd': case 'y': this.pending = k; this.showPending(); return done();
      case 'D': { const le = this.lineEndAt(pos); this.setReg(this.ta.value.slice(pos, le), false); this.replaceRange(pos, le, ''); return done(); }
      case 'p': this.paste(true); return done();
      case 'P': this.paste(false); return done();
      case 'x': case 'Delete': if (pos < this.lineEndAt(pos)) { this.setReg(this.ta.value[pos], false); this.replaceRange(pos, pos + 1, ''); } return done();
      case 'u': document.execCommand('undo'); return done();
      case 'i': this.setMode('insert'); return done();
      case 'a': this.cursor(Math.min(pos + 1, this.lineEndAt(pos))); this.setMode('insert'); return done();
      case 'A': this.cursor(this.lineEndAt(pos)); this.setMode('insert'); return done();
      case 'I': this.cursor(this.firstNonBlank(cur)); this.setMode('insert'); return done();
      case 'o': case 'O': {
        const indent = /^[ \t]*/.exec(this.ta.value.slice(this.lineStartAt(pos), this.lineEndAt(pos)))[0];
        if (k === 'o') { const le = this.lineEndAt(pos); this.replaceRange(le, le, '\n' + indent); }
        else { const ls = this.lineStartAt(pos); this.replaceRange(ls, ls, indent + '\n'); this.cursor(ls + indent.length); }
        this.setMode('insert');
        return done();
      }
      case 'V': this.vAnchor = this.vHead = cur; this.setMode('vline'); this.selectVline(); return done();
      case 'h': case 'Backspace': if (pos > this.lineStartAt(pos)) this.cursor(pos - 1); return done();
      case 'l': if (pos < this.lineEndAt(pos)) this.cursor(pos + 1); return done();
      case 'j': case 'Enter': this.moveVert(1); return done();
      case 'k': this.moveVert(-1); return done();
      case '0': this.cursor(this.lineStartAt(pos)); return done();
      case '$': this.cursor(this.lineEndAt(pos)); return done();
      case 'G': this.cursor(this.lineStart0(this.lineCount - 1)); return done();
      case 'Tab': return done();
    }
    if (k.length === 1) return done(); // swallow other characters in normal mode
    return false; // arrows, Home/End, PageUp/Down keep their default behaviour
  }

  setDirty(d) {
    this.dirty = d;
    this.saveBtn.disabled = !d;
    app.markTabDirty && app.markTabDirty(this, d);
  }

  async load(line, endLine) {
    const r = await api(`/api/fs/read?path=${encodeURIComponent(this.path)}`);
    if (r.binary || r.tooLarge) {
      clear(this.body).append(h('div', { class: 'diff-empty' }, r.binary ? `Binary file (${r.size} bytes)` : `File too large to edit (${r.size} bytes)`));
      return;
    }
    this.ta.value = r.content;
    this.mtime = r.mtime;
    this.setDirty(false);
    this.updateGutter();
    this.setupHighlight();
    this.updateConflict();
    this.onSession();
    if (line) requestAnimationFrame(() => this.goto(line, endLine));
  }

  async reload(force) {
    if (this.dirty && force && !await confirmDlg('Reload file', 'Discard your unsaved changes and reload from disk?', { okLabel: 'Discard & reload', danger: true })) return;
    const st = this.ta.scrollTop, sel = this.ta.selectionStart;
    await this.load();
    this.ta.scrollTop = st;
    this.ta.selectionStart = this.ta.selectionEnd = Math.min(sel, this.ta.value.length);
    clear(this.bannerEl);
  }

  async checkDisk() {
    if (!this.mtime) return;
    let r;
    try { r = await api(`/api/fs/stat?path=${encodeURIComponent(this.path)}`); } catch { return; }
    if (!r.exists) {
      clear(this.bannerEl).append(h('div', { class: 'banner red' }, 'This file was deleted on disk.'));
      return;
    }
    if (r.mtime === this.mtime) return;
    if (!this.dirty) { await this.reload(false); return; }
    clear(this.bannerEl).append(h('div', { class: 'banner' }, 'The file changed on disk (maybe by the agent).',
      h('button', { class: 'btn small', onclick: guard(() => this.reload(false)) }, 'Load disk version'),
      h('button', { class: 'btn small', onclick: () => { this.mtime = r.mtime; clear(this.bannerEl); } }, 'Keep mine')));
  }

  updateGutter() {
    this.lineCount = countLines(this.ta.value);
    const parts = new Array(this.lineCount);
    for (let i = 0; i < this.lineCount; i++) parts[i] = i + 1;
    this.gutterLines.textContent = parts.join('\n');
    const digits = String(this.lineCount).length;
    this.gutter.style.width = Math.max(56, 26 + digits * 8.5) + 'px';
    this.renderMarkers();
  }

  renderMarkers() {
    clear(this.markers);
    const cs = commentsFor(this.path).filter(c => c.side !== 'old');
    const lh = this.lh(), pt = this.padTop();
    const byLine = new Map();
    for (const c of cs) { const k = c.line || 1; if (!byLine.has(k)) byLine.set(k, []); byLine.get(k).push(c); }
    for (const [line, list] of byLine) {
      const open = list.some(c => c.status === 'open' || c.status === 'pending');
      const agent = list.every(c => c.author === 'agent');
      this.markers.appendChild(h('div', {
        class: `ed-marker ${open ? (agent ? 'agent' : 'user') : 'done'}`, style: { top: (pt + (line - 1) * lh) + 'px' },
        title: list.map(c => `[${c.author}/${c.status}] ${c.text}`).join('\n\n'),
        onclick: () => { this.showSide(true); this.flashComment(list[0].id); this.goto(line); },
      }, list.length > 1 ? String(list.length) : '●'));
    }
    this.sideToggle.lastChild.textContent = String(cs.length);
    this.nav.setCount(byLine.size);
  }

  /** Move the cursor to the previous (-1) / next (+1) commented line; wraps around. */
  gotoComment(delta) {
    const cs = commentsFor(this.path).filter(c => c.side !== 'old' && c.line > 0).sort((a, b) => a.line - b.line);
    if (!cs.length) return;
    const cur = this.currentLines()[0];
    const c = delta > 0 ? cs.find(x => x.line > cur) || cs[0] : [...cs].reverse().find(x => x.line < cur) || cs[cs.length - 1];
    this.goto(c.line, c.endLine);
    if (!this.side.classList.contains('hidden')) this.flashComment(c.id);
  }

  /** Bring comment `c` into view: its line, and the card in the comments panel. */
  revealComment(c) {
    if (c.line > 0 && c.side !== 'old') this.goto(c.line, c.endLine);
    this.showSide(true);
    this.flashComment(c.id);
  }

  renderSide() {
    const cs = commentsFor(this.path);
    clear(this.side).append(h('div', { class: 'side-head' }, h('span', { class: 'grow' }, `Comments in this file (${cs.length})`),
      h('button', { class: 'iconbtn', onclick: () => this.toggleSide() }, '×')));
    if (!S.session) this.side.append(h('div', { class: 'pad muted' }, 'No active review session. Click a line number to start one and comment.'));
    else if (!cs.length) this.side.append(h('div', { class: 'pad muted' }, 'No comments yet. Click a line number in the gutter to add one.'));
    for (const c of cs.sort((a, b) => (a.line || 0) - (b.line || 0))) {
      this.side.append(renderComment(c, { onLoc: () => this.goto(c.line, c.endLine) }));
    }
  }

  toggleSide() { this.showSide(this.side.classList.contains('hidden')); }
  showSide(on) { this.side.classList.toggle('hidden', !on); if (on) this.renderSide(); }

  flashComment(id) {
    const el = this.side.querySelector(`[data-cid="${CSS.escape(id)}"]`);
    if (el) { el.scrollIntoView({ block: 'center' }); el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 1500); }
  }

  /** Mirror text from another view of the same file (split editors), keeping this view's scroll and cursor. */
  syncFrom(other) {
    if (this.ta.value === other.ta.value) { this.setDirty(other.dirty); return; }
    const st = this.ta.scrollTop, sl = this.ta.scrollLeft, a = this.ta.selectionStart, b = this.ta.selectionEnd;
    this.ta.value = other.ta.value;
    this.ta.setSelectionRange(Math.min(a, this.ta.value.length), Math.min(b, this.ta.value.length));
    this.ta.scrollTop = st; this.ta.scrollLeft = sl;
    this.mtime = other.mtime;
    this.setDirty(other.dirty);
    if (countLines(this.ta.value) !== this.lineCount) this.updateGutter();
    this.onTextChanged();
    this.scheduleConflictCheck();
  }

  // ---------------------------------------------------------------- merge conflicts
  scheduleConflictCheck() {
    clearTimeout(this.conflictT);
    this.conflictT = setTimeout(() => this.updateConflict(), 250);
  }

  /** Red border + banner while git reports a conflict or conflict markers remain in the text. */
  updateConflict() {
    const markers = countConflictBlocks(this.ta.value);
    const git = (S.git?.files || []).some(f => f.path === this.path && f.conflict);
    const on = markers > 0 || git;
    const sig = `${on}:${markers}:${git}`;
    if (sig === this.conflictSig) return;
    if (!this.lang && (markers > 0) !== this.hlOn) this.setupHighlight();
    this.conflictSig = sig;
    this.conflicted = on;
    this.el.classList.toggle('conflicted', on);
    clear(this.conflictEl);
    if (!on) return;
    const msg = markers > 0
      ? `${markers} conflict block${markers === 1 ? '' : 's'} left. Keep the right version of each block, delete the <<<<<<< / ======= / >>>>>>> marker lines, save${git ? ', then mark the file resolved' : ''}.`
      : 'No conflict markers left, but git still reports this file as conflicted. Save, then mark it resolved.';
    this.conflictEl.append(h('div', { class: 'banner red conflict-banner' },
      icon('alert', 15), h('b', null, git ? 'Merge conflict' : 'Conflict markers'), h('span', { class: 'grow' }, msg),
      markers > 0 ? h('button', { class: 'btn small', title: 'Jump to the next conflict block', onclick: () => this.nextConflict() }, 'Next conflict') : null,
      git ? h('button', { class: 'btn small', title: 'Stage the file (git add) to mark the conflict resolved', onclick: guard(() => this.markResolved()) }, icon('check', 13), 'Mark resolved') : null));
  }

  nextConflict() {
    const v = this.ta.value;
    const re = /^<{7}(?: |$)/gm;
    re.lastIndex = v.indexOf('\n', this.ta.selectionStart) + 1 || v.length;
    let m = re.exec(v);
    if (!m) { re.lastIndex = 0; m = re.exec(v); }
    if (m) this.goto(countLines(v.slice(0, m.index)));
  }

  async markResolved() {
    const markers = countConflictBlocks(this.ta.value);
    if (markers > 0 && !await confirmDlg('Conflict markers left', `${this.path} still contains ${markers} conflict block(s). Mark it resolved anyway?`, { okLabel: 'Mark resolved', danger: true })) return;
    if (this.dirty) await this.save();
    await api('/api/git/stage', { paths: [this.path] });
    toast(`${this.path} marked resolved`, 'ok', 2000);
    app.refreshGit && app.refreshGit();
  }

  /** Re-read editor-related settings (vim mode, highlighting). */
  applySettings() {
    this.vimOn = S.settings?.merged?.vimMode !== false;
    this.setMode(this.vimOn ? this.mode : 'insert');
    this.setupHighlight();
  }

  onSession() {
    this.renderMarkers();
    if (!this.side.classList.contains('hidden')) this.renderSide();
  }

  lineOffset(line) {
    const v = this.ta.value;
    let pos = 0;
    for (let i = 1; i < line; i++) { const n = v.indexOf('\n', pos); if (n < 0) return v.length; pos = n + 1; }
    return pos;
  }

  goto(line, endLine) {
    line = Math.max(1, Math.min(line || 1, this.lineCount));
    endLine = Math.max(line, Math.min(endLine || line, this.lineCount));
    const start = this.lineOffset(line);
    let end = this.lineOffset(endLine + 1);
    if (end > start && this.ta.value[end - 1] === '\n') end--;
    this.ta.focus({ preventScroll: true });
    this.ta.setSelectionRange(start, start);
    const lh = this.lh();
    this.ta.scrollTop = Math.max(0, (line - 1) * lh - this.ta.clientHeight / 3);
    this.hl.style.display = 'block';
    this.hl.style.opacity = '1';
    this.hl.style.top = (this.padTop() + (line - 1) * lh) + 'px';
    this.hl.style.height = ((endLine - line + 1) * lh) + 'px';
    this.syncScroll();
    clearTimeout(this.hlT);
    this.hlT = setTimeout(() => { this.hl.style.opacity = '0'; }, 1600);
  }

  async gotoPrompt() {
    const v = await promptDlg('Go to line', 'Line number', '');
    const n = parseInt(v, 10);
    if (n > 0) this.goto(n);
  }

  currentLines() {
    const v = this.ta.value;
    const a = countLines(v.slice(0, this.ta.selectionStart));
    let b = countLines(v.slice(0, this.ta.selectionEnd));
    if (this.ta.selectionEnd > this.ta.selectionStart && v[this.ta.selectionEnd - 1] === '\n') b--;
    return [a, Math.max(a, b)];
  }

  commentSelection() { const [a, b] = this.currentLines(); this.commentLines(a, b); }

  commentLines(a, b) {
    const lines = this.ta.value.split('\n');
    const snippet = lines.slice(a - 1, b).join('\n');
    addCommentFlow({ file: this.path, line: a, endLine: b > a ? b : 0, side: 'new', snippet });
  }

  async save() {
    if (!this.dirty) return;
    const r = await api('/api/fs/write', { path: this.path, content: this.ta.value });
    this.mtime = r.mtime;
    this.setDirty(false);
    clear(this.bannerEl);
    toast(`Saved ${this.path}`, 'ok', 1500);
    app.onFileSaved && app.onFileSaved(this.path, this);
    app.refreshGit && app.refreshGit();
  }
}

const CONFLICT_LINE = /^(<{7}|={7}|>{7}|\|{7})(?: |$)/;

/** Number of `<<<<<<<` … `>>>>>>>` blocks (marker lines at the start of a line). */
function countConflictBlocks(s) {
  const open = s.match(/^<{7}(?: |$)/gm);
  const close = s.match(/^>{7}(?: |$)/gm);
  return open && close ? Math.min(open.length, close.length) : 0;
}

function countLines(s) {
  let n = 1;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) n++;
  return n;
}
