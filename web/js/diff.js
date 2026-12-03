// Unified-diff parser and renderer (unified / side-by-side) with inline review comments.

import { icon } from './icons.js';
import { h, S, app, clear, guard, lsGet, lsSet } from './util.js';
import { renderComment, addCommentFlow, commentsFor, commentNav } from './review.js';
import { langFor, tokenize, initialState } from './highlight.js';

/** Syntax tokens for each line of a hunk; old and new sides keep their own tokenizer state. */
function highlightHunk(lang, hk) {
  let so = initialState(), sn = initialState();
  for (const l of hk.lines) {
    if (l.t === '\\') continue;
    if (l.t !== '+') { const r = tokenize(lang, l.s, so); so = r.state; l.ho = r.tokens; }
    if (l.t !== '-') { const r = tokenize(lang, l.s, sn); sn = r.state; l.hn = r.tokens; }
  }
}

function codeNodes(tokens) {
  return tokens.map(([t, text]) => (t ? h('span', { class: 't-' + t }, text) : document.createTextNode(text)));
}

export function parseDiff(text) {
  const files = [];
  let f = null, hunk = null, o = 0, n = 0;
  const newFile = () => { f = { oldPath: '', newPath: '', status: 'M', binary: false, hunks: [], meta: [] }; files.push(f); hunk = null; };
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ') || line.startsWith('diff --cc ')) {
      newFile();
      const m = /^diff --git a\/(.*) b\/(.*)$/.exec(line);
      if (m) { f.oldPath = m[1]; f.newPath = m[2]; }
      continue;
    }
    if (!f) { if (line.startsWith('--- ')) newFile(); else continue; }
    if (line.startsWith('@@')) {
      const m = /^@@+ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@+(.*)$/.exec(line);
      hunk = { header: line, lines: [] };
      o = m ? +m[1] : 0; n = m ? +m[2] : 0;
      f.hunks.push(hunk);
      continue;
    }
    if (!hunk) {
      if (line.startsWith('--- ')) { const p = line.slice(4); if (p === '/dev/null') f.status = 'A'; else f.oldPath = p.replace(/^a\//, ''); }
      else if (line.startsWith('+++ ')) { const p = line.slice(4); if (p === '/dev/null') f.status = 'D'; else f.newPath = p.replace(/^b\//, ''); }
      else if (line.startsWith('new file')) f.status = 'A';
      else if (line.startsWith('deleted file')) f.status = 'D';
      else if (line.startsWith('rename from ')) { f.status = 'R'; f.oldPath = line.slice(12); }
      else if (line.startsWith('rename to ')) { f.status = 'R'; f.newPath = line.slice(10); }
      else if (line.startsWith('Binary files') || line.startsWith('GIT binary patch')) f.binary = true;
      else f.meta.push(line);
      continue;
    }
    const c = line[0];
    if (c === '+') hunk.lines.push({ t: '+', s: line.slice(1), n: n++ });
    else if (c === '-') hunk.lines.push({ t: '-', s: line.slice(1), o: o++ });
    else if (c === ' ') hunk.lines.push({ t: ' ', s: line.slice(1), o: o++, n: n++ });
    else if (c === '\\') hunk.lines.push({ t: '\\', s: line });
  }
  for (const x of files) { if (!x.newPath) x.newPath = x.oldPath; if (!x.oldPath) x.oldPath = x.newPath; }
  return files;
}

const ST_BADGE = { A: ['added', 'green'], D: ['deleted', 'red'], R: ['renamed', 'blue'], M: ['modified', 'yellow'] };

export class DiffView {
  /**
   * load: async () => unified diff text
   * commentable: comments can be added
   * ref: version shown on the new side ('' = working tree); oldRef: version on the old side
   * onComment: called after a comment was added (compare view uses it)
   * modeKey: localStorage key for the unified/side-by-side preference
   * commentsKey: localStorage key for showing/hiding comments; with it, `commentsBtn` toggles them
   */
  constructor({ title, load, commentable = false, subtitle, ref = '', oldRef = '', onComment, modeKey = 'diffMode', defaultMode = 'unified', bare = false, commentsKey = null }) {
    this.load = load;
    this.commentable = commentable;
    this.ref = ref;
    this.oldRef = oldRef;
    this.onComment = onComment;
    this.modeKey = modeKey;
    this.mode = lsGet(modeKey, defaultMode);
    this.files = [];
    this.collapsed = new Set();
    this.el = h('div', { class: 'editor' });
    this.modeBtn = h('button', { class: 'btn small', onclick: () => { this.mode = this.mode === 'unified' ? 'split' : 'unified'; lsSet(this.modeKey, this.mode); this.modeBtn.textContent = this.modeLabel(); this.render(); } }, this.modeLabel());
    this.body = h('div', { class: `diff ${commentable ? 'commentable' : ''}` });
    this.nav = commentNav((d) => this.gotoComment(d));
    this.commentsKey = commentsKey;
    this.commentsShown = commentsKey ? lsGet(commentsKey, true) !== false : true;
    this.commentsBtn = commentsKey ? h('button', { class: 'btn small cm-toggle', onclick: () => this.setCommentsShown(!this.commentsShown) }) : null;
    this.setCommentsShown(this.commentsShown, false);
    this.toolbar = h('div', { class: 'toolbar', style: bare ? { display: 'none' } : {} },
      h('span', { class: 'path grow' }, title || ''),
      subtitle ? h('span', { class: 'muted', style: { fontSize: '12px' } }, subtitle) : null,
      commentable ? h('span', { class: 'hint' }, 'click a line number to comment') : null,
      commentable ? this.nav.el : null,
      this.modeBtn,
      h('button', { class: 'btn small', onclick: guard(() => this.refresh()) }, icon('refresh', 14), 'Refresh'));
    this.el.append(this.toolbar, this.body);
  }

  toggleMode() { this.modeBtn.click(); }

  /** Show or hide the comments in this diff (remembered under `commentsKey`). */
  setCommentsShown(on, remember = true) {
    this.commentsShown = !!on;
    if (remember && this.commentsKey) lsSet(this.commentsKey, this.commentsShown);
    this.body.classList.toggle('no-comments', !this.commentsShown);
    this.updateCommentsBtn();
  }

  updateCommentsBtn() {
    const b = this.commentsBtn;
    if (!b) return;
    const n = this.body.querySelectorAll('.comment[data-cid]').length;
    clear(b).append(icon(this.commentsShown ? 'review' : 'commentOff', 13), `Comments${!this.commentsShown && n ? ` (${n})` : ''}`);
    b.classList.toggle('on', this.commentsShown);
    b.setAttribute('aria-pressed', String(this.commentsShown));
    b.title = this.commentsShown ? 'Comments shown. Click to hide them' : `Comments hidden${n ? ` (${n} in this file)` : ''}. Click to show them`;
  }

  modeLabel() { return this.mode === 'unified' ? 'Side by side' : 'Unified'; }

  async refresh() {
    const text = await this.load();
    this.files = parseDiff(text || '');
    this.render();
  }

  onSession() { if (this.commentable) this.render(); }

  render() {
    const st = this.body.scrollTop;
    clear(this.body);
    if (!this.files.length) { this.body.append(h('div', { class: 'diff-empty' }, 'No changes.')); return; }
    for (const f of this.files) this.body.append(this.renderFile(f));
    this.body.scrollTop = st;
    this.nav.setCount(this.body.querySelectorAll('.comment[data-cid]').length);
    this.updateCommentsBtn();
  }

  /** Comments shown in the diff, top to bottom (skips folded files). */
  commentEls() { return [...this.body.querySelectorAll('.comment[data-cid]')].filter(e => e.offsetParent); }

  /** Scroll so `el` sits a little below the top (with the code it is about above it) and flash it. */
  showComment(el) {
    const y = el.getBoundingClientRect().top - this.body.getBoundingClientRect().top;
    this.body.scrollTop += y - Math.min(120, this.body.clientHeight / 3);
    el.classList.add('flash');
    setTimeout(() => el.classList.remove('flash'), 1200);
  }

  /** Previous (-1) / next (+1) comment relative to the scroll position; wraps around. */
  gotoComment(delta) {
    if (!this.commentsShown) this.setCommentsShown(true);
    const els = this.commentEls();
    if (!els.length) return;
    const top = this.body.getBoundingClientRect().top, mark = Math.min(120, this.body.clientHeight / 3);
    const ys = els.map(e => e.getBoundingClientRect().top - top);
    let i;
    if (delta > 0) { i = ys.findIndex(y => y > mark + 4); if (i < 0) i = 0; }
    else { i = -1; ys.forEach((y, k) => { if (y < mark - 4) i = k; }); if (i < 0) i = els.length - 1; }
    this.showComment(els[i]);
  }

  /** Starts of the blocks of changed lines, top to bottom (skips folded files). */
  changeEls() { return [...this.body.querySelectorAll('tr.chg')].filter(e => e.offsetParent); }

  /**
   * Previous (-1) / next (+1) block of changes relative to the scroll position (F8 / F9).
   * Returns false when there is none in that direction (the compare view then moves to another file);
   * `wrap` goes around instead.
   */
  gotoChange(delta, { wrap = true } = {}) {
    const els = this.changeEls();
    if (!els.length) return false;
    const top = this.body.getBoundingClientRect().top, mark = Math.min(120, this.body.clientHeight / 3);
    const ys = els.map(e => e.getBoundingClientRect().top - top);
    // step from the block shown last while the view has not been scrolled since (it may sit above the mark
    // when the view cannot scroll that far); otherwise go by position. At the very top nothing counts as seen.
    const last = this.lastChg && this.lastChg.st === this.body.scrollTop ? els.indexOf(this.lastChg.el) : -1;
    const lo = this.body.scrollTop === 0 ? -Infinity : mark + 4;
    let i;
    if (last >= 0) i = last + delta < els.length ? last + delta : -1;
    else if (delta > 0) i = ys.findIndex(y => y > lo);
    else { i = -1; ys.forEach((y, k) => { if (y < mark - 4) i = k; }); }
    if (i < 0) { if (!wrap) return false; i = delta > 0 ? 0 : els.length - 1; }
    this.showChange(els[i]);
    return true;
  }

  /** Scroll a change block into place (a third down the view) and flash it. */
  showChange(el) {
    const y = el.getBoundingClientRect().top - this.body.getBoundingClientRect().top;
    this.body.scrollTop += y - Math.min(120, this.body.clientHeight / 3);
    this.lastChg = { el, st: this.body.scrollTop };
    el.classList.add('flash');
    setTimeout(() => el.classList.remove('flash'), 900);
  }

  /** Bring one comment (by id) into view; false if it is not in this diff. */
  revealComment(id) {
    const el = this.body.querySelector(`.comment[data-cid="${CSS.escape(id)}"]`);
    if (!el) return false;
    if (!this.commentsShown) this.setCommentsShown(true);
    this.showComment(el);
    return true;
  }

  /** After opening: bring the first open comment (else the first comment) into view. */
  firstComment() {
    const els = this.commentEls();
    const c = els.find(e => /\bst-(open|pending|accepted)\b/.test(e.className)) || els[0];
    if (c) this.showComment(c);
  }

  renderFile(f) {
    const path = f.newPath || f.oldPath;
    const [lbl, color] = ST_BADGE[f.status] || ['changed', ''];
    const comments = this.commentable ? commentsFor(path, this.ref) : [];
    const used = new Set();
    let adds = 0, dels = 0;
    for (const hk of f.hunks) for (const l of hk.lines) { if (l.t === '+') adds++; else if (l.t === '-') dels++; }
    const wrap = h('div', { class: 'diff-file' });
    const content = h('div', { style: { display: this.collapsed.has(path) ? 'none' : '' } });
    const head = h('div', { class: 'diff-fhead', onclick: () => {
      if (this.collapsed.has(path)) this.collapsed.delete(path); else this.collapsed.add(path);
      content.style.display = this.collapsed.has(path) ? 'none' : '';
    } },
    h('span', { class: `badge ${color}` }, lbl),
    h('span', { class: 'p grow ellipsis' }, f.status === 'R' ? `${f.oldPath} → ${f.newPath}` : path),
    h('span', { class: 'muted', style: { fontSize: '12px' } }, h('span', { style: { color: 'var(--green)' } }, `+${adds}`), ' ', h('span', { style: { color: 'var(--red)' } }, `−${dels}`)),
    f.status !== 'D' ? h('button', { class: 'btn small', onclick: (e) => { e.stopPropagation(); app.openFile(path); } }, 'Open file') : null);
    wrap.append(head, content);
    if (f.binary) { content.append(h('div', { class: 'bin' }, 'Binary file changed')); return wrap; }
    if (!f.hunks.length) { content.append(h('div', { class: 'bin' }, f.meta.join('\n') || 'No textual changes (mode/rename only)')); return wrap; }

    // syntax colours (same highlighter as the editor), unless disabled or the diff is huge
    const lang = S.settings?.merged?.syntaxHighlight !== false ? langFor(path) : null;
    const total = f.hunks.reduce((n, hk) => n + hk.lines.length, 0);
    const hl = !!lang && total < 20000;
    if (hl) for (const hk of f.hunks) if (!hk.hl) { highlightHunk(lang, hk); hk.hl = true; }
    /** Cell content for line `l` on `side` ('old' | 'new'). */
    const code = (l, side) => {
      const toks = hl ? (side === 'old' ? l.ho : l.hn) : null;
      return toks ? codeNodes(toks) : l.s;
    };

    const commentRow = (side, line, colspan) => {
      const list = comments.filter(c => (c.side || 'new') === side && (c.endLine || c.line) === line);
      if (!list.length) return null;
      list.forEach(c => used.add(c.id));
      return h('tr', { class: 'crow' }, h('td', { colspan }, list.map(c => renderComment(c, { onLoc: () => app.openFile(path, c.line, c.endLine) }))));
    };
    const lnCell = (num, side, text, extraCls = '') => {
      const can = this.commentable && num && !(side === 'new' && f.status === 'D');
      return h('td', { class: `ln ${can ? 'can' : ''} ${extraCls}`, title: can ? 'Comment on this line' : null,
        onclick: can ? () => addCommentFlow({ file: path, line: num, side, snippet: text, ref: this.ref, oldRef: this.oldRef, oldFile: f.oldPath, onAdded: async () => { if (!this.commentsShown) this.setCommentsShown(true); await this.onComment?.(); } }) : null }, num ? String(num) : '');
    };

    const table = h('table', { class: hl ? 'lang-' + lang : '' }, this.mode === 'unified'
      ? h('colgroup', null, h('col', { style: { width: '52px' } }), h('col', { style: { width: '52px' } }), h('col', { style: { width: '18px' } }), h('col'))
      : h('colgroup', null, h('col', { style: { width: '52px' } }), h('col'), h('col', { style: { width: '52px' } }), h('col')));
    if (this.mode === 'unified') {
      for (const hk of f.hunks) {
        table.append(h('tr', { class: 'hunk' }, h('td', { colspan: 4 }, hk.header)));
        let prev = ' ';
        for (const l of hk.lines) {
          if (l.t === '\\') { table.append(h('tr', null, h('td', { class: 'ln' }), h('td', { class: 'ln' }), h('td', { class: 'sg' }), h('td', { class: 'muted' }, l.s))); continue; }
          const cls = l.t === '+' ? 'add' : l.t === '-' ? 'del' : '';
          const start = cls && prev === ' ';  // first line of a block of changes (F8 / F9 stop here)
          prev = l.t;
          table.append(h('tr', { class: `${cls} ${start ? 'chg' : ''}` },
            lnCell(l.o, 'old', l.s), lnCell(l.n, 'new', l.s),
            h('td', { class: 'sg' }, l.t === ' ' ? '' : l.t), h('td', null, code(l, l.t === '-' ? 'old' : 'new'))));
          const cr = l.t === '-' ? commentRow('old', l.o, 4) : commentRow('new', l.n, 4);
          if (cr) table.append(cr);
        }
      }
    } else {
      for (const hk of f.hunks) {
        table.append(h('tr', { class: 'hunk' }, h('td', { colspan: 4 }, hk.header)));
        const ls = hk.lines.filter(l => l.t !== '\\');
        let i = 0;
        while (i < ls.length) {
          if (ls[i].t === ' ') {
            const l = ls[i++];
            table.append(h('tr', null, lnCell(l.o, 'old', l.s), h('td', null, code(l, 'old')), lnCell(l.n, 'new', l.s), h('td', null, code(l, 'new'))));
            const cr = commentRow('new', l.n, 4); if (cr) table.append(cr);
            continue;
          }
          const dels = [], adds = [];
          while (i < ls.length && ls[i].t === '-') dels.push(ls[i++]);
          while (i < ls.length && ls[i].t === '+') adds.push(ls[i++]);
          const m = Math.max(dels.length, adds.length);
          for (let k = 0; k < m; k++) {
            const d = dels[k], a = adds[k];
            table.append(h('tr', { class: k === 0 ? 'chg' : '' },
              d ? lnCell(d.o, 'old', d.s, 'code-del') : h('td', { class: 'ln empty' }),
              h('td', { class: d ? 'code-del' : 'empty' }, d ? code(d, 'old') : ''),
              a ? lnCell(a.n, 'new', a.s, 'code-add') : h('td', { class: 'ln empty' }),
              h('td', { class: a ? 'code-add' : 'empty' }, a ? code(a, 'new') : '')));
            const c1 = d ? commentRow('old', d.o, 4) : null; if (c1) table.append(c1);
            const c2 = a ? commentRow('new', a.n, 4) : null; if (c2) table.append(c2);
          }
        }
      }
    }
    const rest = comments.filter(c => !used.has(c.id));
    if (rest.length) {
      content.append(h('div', { class: 'crest' }, h('div', { class: 'hint', style: { padding: '4px 10px' } }, 'Comments on lines outside the visible hunks:'),
        rest.map(c => renderComment(c, { onLoc: () => app.openFile(path, c.line, c.endLine) }))));
    }
    content.append(table);
    return wrap;
  }
}
