// Compare view: branch/commit B against A (or A against the working tree).
// Left: changed files with stats and comment counts, commits in the range — hidden when this is the active
// review session's comparison, whose Review panel (sidebar) already lists the same files in the same groups.
// Right: side-by-side (or unified) diff of the selected file; click line numbers to comment.

import { icon } from './icons.js';
import { h, api, S, app, toast, guard, clear, qs, basename, dirname, lsGet, lsSet } from './util.js';
import { DiffView } from './diff.js';
import { fileModeToggle, compareLabel, openCommentCounts, commentBadge, reviewedState, reviewedToggle, setReviewed, groupFiles, fileGroups, nextToReview, markCompareSelection, isSessionCompare } from './review.js';

const ST = { M: ['M', 'st-M', 'modified'], A: ['A', 'st-A', 'added'], '?': ['U', 'st-A', 'untracked'], D: ['D', 'st-D', 'deleted'], R: ['R', 'st-R', 'renamed'], C: ['C', 'st-R', 'copied'], T: ['T', 'st-M', 'type changed'] };

export class CompareView {
  constructor({ from = '', to = '', dots = 3, path = '' } = {}) {
    this.spec = { from, to, dots: dots === 2 ? 2 : 3 };
    this.selected = path;
    this.data = null;
    this.el = h('div', { class: 'editor compare' });
    this.fromIn = h('input', { type: 'text', class: 'mono', list: 'cmp-refs', placeholder: 'base (branch / commit)', onkeydown: (e) => { if (e.key === 'Enter') this.apply(); } });
    this.toIn = h('input', { type: 'text', class: 'mono', list: 'cmp-refs', placeholder: 'working tree', onkeydown: (e) => { if (e.key === 'Enter') this.apply(); } });
    this.dotsSel = h('select', { title: 'How to compare', onchange: () => this.apply() },
      h('option', { value: '3', title: 'Diff against the merge base, like a GitLab/GitHub merge request: only what this side changed' }, '… since branch point (like a merge request)'),
      h('option', { value: '2', title: 'Diff against the current tip of the base: also shows its newer commits as removed lines' }, '.. against base tip'));
    this.datalist = h('datalist', { id: 'cmp-refs' });
    this.stats = h('span', { class: 'cmp-stats' });
    this.list = h('div', { class: 'cmp-files' });
    this.right = h('div', { class: 'cmp-right' });
    this.el.append(
      h('div', { class: 'toolbar cmp-bar' },
        h('span', { class: 'muted' }, 'Compare'), this.toIn,
        h('span', { class: 'muted' }, 'against'), this.fromIn, this.datalist,
        h('button', { class: 'iconbtn', title: 'Swap sides', onclick: () => this.swap() }, icon('refresh', 14)),
        this.dotsSel,
        h('button', { class: 'btn small', onclick: guard(() => this.apply()) }, 'Compare'),
        h('span', { class: 'grow' }), this.stats,
        h('button', { class: 'btn small review primary', title: 'Use this comparison in the active review session and run the review agent', onclick: guard(() => app.reviewCompare(this.spec)) }, icon('play', 14), 'Review this comparison')),
      h('div', { class: 'split' }, this.leftEl = h('div', { class: 'left' }, this.list), this.right));
    this.fillInputs();
    this.loadRefs();
  }

  fillInputs() {
    this.fromIn.value = this.spec.from;
    this.toIn.value = this.spec.to;
    this.dotsSel.value = String(this.spec.dots);
  }

  async loadRefs() {
    try {
      const b = await api('/api/git/branches');
      clear(this.datalist).append([...b.local, ...b.remote].map(x => h('option', { value: x.name })), b.tags.map(t => h('option', { value: t })));
    } catch { /* not a repo */ }
  }

  swap() {
    if (!this.spec.to) { toast('Cannot swap with the working tree', 'warn'); return; }
    this.spec = { from: this.spec.to, to: this.spec.from, dots: this.spec.dots };
    this.fillInputs();
    this.refresh().catch(e => toast(e.message, 'error'));
  }

  async apply() {
    this.spec = { from: this.fromIn.value.trim(), to: this.toIn.value.trim(), dots: this.dotsSel.value === '2' ? 2 : 3 };
    this.fillInputs();
    this.selected = '';
    await this.refresh();
    app.updateCompareTab && app.updateCompareTab(this);
  }

  title() { return compareLabel(this.spec) || 'Compare'; }

  async refresh() {
    const d = await api(`/api/git/compare?${qs({ from: this.spec.from, to: this.spec.to, dots: this.spec.dots })}`);
    this.spec.from = d.from;
    this.fromIn.value = d.from;
    this.data = d;
    clear(this.stats).append(
      h('span', null, `${d.files.length} file${d.files.length === 1 ? '' : 's'}`),
      h('span', { class: 'add' }, `+${d.add}`), h('span', { class: 'del' }, `−${d.del}`),
      d.to ? h('span', { class: 'muted' }, `${d.commits.length} commit${d.commits.length === 1 ? '' : 's'}`) : null);
    if (!d.files.some(f => f.path === this.selected)) this.selected = (this.ordered()[0] || {}).path || '';
    this.syncLayout();
    this.renderList();
    await this.showFile();
  }

  onSession() { this.syncLayout(); this.renderList(); if (this.diff) this.diff.onSession(); }

  /** The session's own comparison is navigated from the Review panel; other comparisons keep their file list here. */
  usesSidebar() { return isSessionCompare(this.spec); }
  syncLayout() { this.leftEl.style.display = this.usesSidebar() ? 'none' : ''; }

  commentRef() { return this.spec.to || ''; }

  renderList() {
    const d = this.data;
    if (!d) return;
    const openCounts = openCommentCounts(this.commentRef());
    const maxChange = Math.max(1, ...d.files.map(f => Math.max(0, f.add) + Math.max(0, f.del)));
    clear(this.list);
    const groups = groupFiles(d.files, openCounts), order = groups.flat();
    if (d.error) this.list.append(h('div', { class: 'pad warn' }, d.error));
    if (!d.files.length) this.list.append(h('div', { class: 'pad muted' }, 'No differences.'));
    const row = (f, { tree } = {}) => {
      const [letter, cls, label] = ST[f.status] || [f.status, '', f.status];
      const st = reviewedState(f);
      const total = Math.max(0, f.add) + Math.max(0, f.del);
      const w = Math.round(40 * total / maxChange);
      const addW = total ? Math.round(w * Math.max(0, f.add) / total) : 0;
      return h('div', { class: `cmp-file ${f.path === this.selected ? 'sel' : ''} ${st === 'yes' ? 'rv-done' : ''}`, title: f.orig ? `${f.orig} → ${f.path}` : f.path, onclick: () => { this.selected = f.path; this.renderList(); this.showFile(); } },
        reviewedToggle(f, (on) => this.afterMark(f, on, order)),
        h('span', { class: `stc ${cls}`, title: label }, letter),
        h('div', { class: 'grow', style: { minWidth: 0 } },
          h('div', { class: 'ellipsis' }, basename(f.path), commentBadge(openCounts.get(f.path)),
            st === 'stale' ? h('span', { class: 'badge yellow', style: { marginLeft: '6px' }, title: 'Changed since you marked it reviewed' }, 'changed') : null),
          f.orig || !tree ? h('div', { class: 'ellipsis muted', style: { fontSize: '11px' } }, f.orig ? `${f.orig} →` : dirname(f.path)) : null),
        f.add < 0 ? h('span', { class: 'muted', style: { fontSize: '11px' } }, 'bin')
          : h('span', { class: 'cmp-counts' }, h('span', { class: 'add' }, `+${f.add}`), h('span', { class: 'del' }, `−${f.del}`),
            h('span', { class: 'cmp-bar-g' }, h('i', { class: 'a', style: { width: addW + 'px' } }), h('i', { class: 'd', style: { width: (w - addW) + 'px' } }))));
    };
    if (d.files.length) this.list.append(h('div', { class: 'cmp-list-head' }, fileModeToggle(() => this.renderList())),
      ...fileGroups('fileGroup.compare', groups, row, () => this.renderList()));
    if (d.to && d.commits.length) {
      this.list.append(h('div', { class: 'section-title', style: { cursor: 'default', marginTop: '8px' } }, h('span', { class: 'grow' }, `Commits (${d.commits.length})`)),
        d.commits.slice().reverse().map(c => h('div', { class: 'list-row', title: `${c.hash}\n${c.author} · ${c.date}`, onclick: () => app.openCommit(c.hash, c.subject) },
          h('span', { class: 'mono muted' }, c.short), h('span', { class: 'ellipsis grow' }, c.subject))));
    }
  }

  /** Files in the order the list shows them: with comments, to review, reviewed. */
  ordered() { return this.data ? groupFiles(this.data.files, openCommentCounts(this.commentRef())).flat() : []; }

  afterReviewed() { this.renderList(); this.showFile(); }

  /** Toggle a file's reviewed mark (the Mark reviewed button). */
  async toggleReviewed(f) {
    const on = reviewedState(f) !== 'yes';
    const order = this.ordered();
    if (!await setReviewed([f], on)) return;
    this.afterMark(f, on, order);
  }

  /** After marking the file on screen as reviewed, open the next file still to review (in list order). */
  afterMark(f, on, order = this.ordered()) {
    if (on && f.path === this.selected) {
      const next = nextToReview(order, f);
      if (next) this.selected = next.path;
    }
    this.afterReviewed();
  }

  /** F8 / F9: previous / next block of changes; past the first / last one of this file, into the file before / after. */
  async gotoChange(delta) {
    if (!this.diff) return;
    if (this.diff.gotoChange(delta, { wrap: false })) return;
    const files = this.ordered();
    const i = files.findIndex(f => f.path === this.selected);
    const n = files[(i + delta + files.length) % files.length];
    if (!n) return;
    if (n.path !== this.selected) {
      this.selected = n.path;
      this.renderList();
      await this.showFile({ noFirstComment: true });
      toast(`${delta > 0 ? 'Next' : 'Previous'} file: ${n.path}`, 'info', 1500);
    }
    const els = this.diff.changeEls();
    if (els.length) this.diff.showChange(delta > 0 ? els[0] : els[els.length - 1]);
  }

  /** Show `path` and bring comment `id` into view in it. */
  async revealComment(path, id) {
    if (path !== this.selected) { this.selected = path; this.renderList(); await this.showFile({ noFirstComment: true }); }
    return this.diff ? this.diff.revealComment(id) : false;
  }

  move(delta) {
    const files = this.ordered();
    const i = files.findIndex(f => f.path === this.selected);
    const n = files[i + delta];
    if (!n) return;
    this.selected = n.path;
    this.renderList();
    this.showFile();
  }

  async showFile({ noFirstComment = false } = {}) {
    markCompareSelection(this.spec, this.selected);
    clear(this.right);
    const d = this.data;
    const f = d && d.files.find(x => x.path === this.selected);
    if (!f) { this.right.append(h('div', { class: 'diff-empty' }, d && d.files.length ? 'Select a file.' : 'Nothing to compare.')); return; }
    const { from, to, dots } = this.spec;
    const oldRef = dots === 3 ? (d.mergeBase || from) : from;
    const order = this.ordered();
    const idx = order.indexOf(f);
    // whole file: so much context that git puts the entire file in one hunk
    const ctx = () => lsGet('compareWholeFile', false) ? 100000 : 4;
    const load = async () => {
      const q = to
        ? { mode: 'range', base: `${from}${dots === 2 ? '..' : '...'}${to}`, path: f.path, context: ctx() }
        : { mode: 'base', base: oldRef, path: f.path, untracked: f.status === '?' ? 1 : 0, context: ctx() };
      return (await api(`/api/git/diff?${qs(q)}`)).diff;
    };
    this.diff = new DiffView({
      title: '', load, commentable: true, ref: to || '', oldRef,
      modeKey: 'compareDiffMode', defaultMode: 'split', bare: true, commentsKey: 'compareComments',
      onComment: async () => {
        // first comment in a compare view: make the active session review this comparison
        const s = S.session;
        if (s && !(s.compare && s.compare.from)) {
          await api('/api/session/update', { id: s.id, compare: this.spec });
          toast(`Session now reviews ${compareLabel(this.spec)}`, 'ok');
        }
      },
    });
    const wholeBtn = h('button', { class: 'btn small cm-toggle' });
    const setWhole = () => {
      const on = !!lsGet('compareWholeFile', false);
      clear(wholeBtn).append(icon('expand', 13), 'Whole file');
      wholeBtn.classList.toggle('on', on);
      wholeBtn.setAttribute('aria-pressed', String(on));
      wholeBtn.title = on ? 'Showing the whole file. Click to show only the changes with a few lines around them' : 'Show the whole file with the changes marked';
    };
    wholeBtn.onclick = guard(async () => { lsSet('compareWholeFile', !lsGet('compareWholeFile', false)); setWhole(); await this.diff.refresh(); });
    setWhole();
    const head = h('div', { class: 'toolbar' },
      h('span', { class: `stc ${(ST[f.status] || [])[1] || ''}` }, (ST[f.status] || [f.status])[0]),
      h('span', { class: 'path grow mono', title: f.orig ? `${f.orig} → ${f.path}` : f.path }, f.orig ? `${f.orig} → ${f.path}` : f.path),
      h('span', { class: 'cmp-sides', title: `Left: ${from}${dots === 3 ? ` (merge base ${oldRef})` : ''}\nRight: ${to || 'working tree'}\nClick a line number to comment (right side = ${to || 'working tree'} line numbers)` },
        h('span', { class: 'del' }, (dots === 3 ? oldRef : from).slice(0, 12)), ' → ', h('span', { class: 'add' }, to || 'working tree')),
      h('button', { class: `btn small rv-btn ${reviewedState(f)}`, title: reviewedState(f) === 'yes' ? 'Marked as reviewed. Click to undo' : 'Mark as reviewed and go to the next file to review', onclick: guard(() => this.toggleReviewed(f)) },
        icon('check', 13), reviewedState(f) === 'yes' ? 'Reviewed' : reviewedState(f) === 'stale' ? 'Changed. Mark reviewed' : 'Mark reviewed'),
      this.diff.commentsBtn,
      wholeBtn,
      this.diff.nav.el,
      h('button', { class: 'btn small', onclick: () => this.diff.toggleMode() }, 'Unified / Side by side'),
      h('button', { class: 'iconbtn', title: 'Previous file', disabled: idx <= 0, onclick: () => this.move(-1) }, icon('arrowUp')),
      h('button', { class: 'iconbtn', title: 'Next file', disabled: idx >= order.length - 1, onclick: () => this.move(1) }, icon('arrowDown')),
      !to && f.status !== 'D' ? h('button', { class: 'btn small', onclick: () => app.openFile(f.path) }, 'Open file') : null);
    this.right.append(head, this.diff.el);
    await this.diff.refresh();
    if (!noFirstComment) this.diff.firstComment();
  }
}

// per project: tabs of different projects share this browser storage
export function lastCompare() { return lsGet(`lastCompare:${S.state.home}`, null); }
export function rememberCompare(spec) { lsSet(`lastCompare:${S.state.home}`, spec); }
