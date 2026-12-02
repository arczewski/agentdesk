// Compare view: branch/commit B against A (or A against the working tree).
// Left: changed files with stats and comment counts, commits in the range.
// Right: side-by-side (or unified) diff of the selected file; click line numbers to comment.

import { icon } from './icons.js';
import { h, api, S, app, toast, guard, clear, qs, basename, dirname, lsGet, lsSet } from './util.js';
import { DiffView } from './diff.js';
import { compareLabel, reviewedState, reviewedToggle, setReviewed, splitReviewed, reviewedGroup } from './review.js';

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
      h('div', { class: 'split' }, h('div', { class: 'left' }, this.list), this.right));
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
    if (!d.files.some(f => f.path === this.selected)) this.selected = d.files[0] ? d.files[0].path : '';
    this.renderList();
    await this.showFile();
  }

  onSession() { this.renderList(); if (this.diff) this.diff.onSession(); }

  commentRef() { return this.spec.to || ''; }

  renderList() {
    const d = this.data;
    if (!d) return;
    const comments = (S.session?.comments || []).filter(c => (c.ref || '') === this.commentRef());
    const maxChange = Math.max(1, ...d.files.map(f => Math.max(0, f.add) + Math.max(0, f.del)));
    clear(this.list);
    const [todo, done] = splitReviewed(d.files);
    this.list.append(h('div', { class: 'section-title', style: { cursor: 'default' } }, h('span', { class: 'grow' }, `Changed files (${d.files.length})`),
      done.length ? h('span', { class: 'muted', style: { textTransform: 'none', letterSpacing: 0 } }, `${done.length} reviewed`) : null));
    if (d.error) this.list.append(h('div', { class: 'pad warn' }, d.error));
    if (!d.files.length) this.list.append(h('div', { class: 'pad muted' }, 'No differences.'));
    else if (!todo.length) this.list.append(h('div', { class: 'pad muted' }, 'All files reviewed.'));
    const row = (f) => {
      const [letter, cls, label] = ST[f.status] || [f.status, '', f.status];
      const st = reviewedState(f);
      const n = comments.filter(c => c.file === f.path).length;
      const total = Math.max(0, f.add) + Math.max(0, f.del);
      const w = Math.round(40 * total / maxChange);
      const addW = total ? Math.round(w * Math.max(0, f.add) / total) : 0;
      return h('div', { class: `cmp-file ${f.path === this.selected ? 'sel' : ''} ${st === 'yes' ? 'rv-done' : ''}`, title: f.orig ? `${f.orig} → ${f.path}` : f.path, onclick: () => { this.selected = f.path; this.renderList(); this.showFile(); } },
        reviewedToggle(f, () => this.afterReviewed()),
        h('span', { class: `stc ${cls}`, title: label }, letter),
        h('div', { class: 'grow', style: { minWidth: 0 } },
          h('div', { class: 'ellipsis' }, basename(f.path), n ? h('span', { class: 'badge blue', style: { marginLeft: '6px' } }, String(n)) : null,
            st === 'stale' ? h('span', { class: 'badge yellow', style: { marginLeft: '6px' }, title: 'Changed since you marked it reviewed' }, 'changed') : null),
          h('div', { class: 'ellipsis muted', style: { fontSize: '11px' } }, f.orig ? `${f.orig} →` : dirname(f.path))),
        f.add < 0 ? h('span', { class: 'muted', style: { fontSize: '11px' } }, 'bin')
          : h('span', { class: 'cmp-counts' }, h('span', { class: 'add' }, `+${f.add}`), h('span', { class: 'del' }, `−${f.del}`),
            h('span', { class: 'cmp-bar-g' }, h('i', { class: 'a', style: { width: addW + 'px' } }), h('i', { class: 'd', style: { width: (w - addW) + 'px' } }))));
    };
    for (const f of todo) this.list.append(row(f));
    this.list.append(reviewedGroup('reviewedOpen.compare', done, row, () => this.renderList()));
    if (d.to && d.commits.length) {
      this.list.append(h('div', { class: 'section-title', style: { cursor: 'default', marginTop: '8px' } }, h('span', { class: 'grow' }, `Commits (${d.commits.length})`)),
        d.commits.slice().reverse().map(c => h('div', { class: 'list-row', title: `${c.hash}\n${c.author} · ${c.date}`, onclick: () => app.openCommit(c.hash, c.subject) },
          h('span', { class: 'mono muted' }, c.short), h('span', { class: 'ellipsis grow' }, c.subject))));
    }
  }

  /** Files in the order the list shows them: to review first, then reviewed. */
  ordered() { return this.data ? splitReviewed(this.data.files).flat() : []; }

  afterReviewed() { this.renderList(); this.showFile(); }

  /** Toggle the selected file's reviewed mark; when marking, jump to the next file still to review. */
  async toggleReviewed(f) {
    const on = reviewedState(f) !== 'yes';
    if (!await setReviewed([f], on)) return;
    if (on) {
      const files = this.data.files;
      const i = files.indexOf(f);
      const next = [...files.slice(i + 1), ...files.slice(0, i)].find(x => reviewedState(x) !== 'yes');
      if (next) this.selected = next.path;
    }
    this.afterReviewed();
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

  async showFile() {
    clear(this.right);
    const d = this.data;
    const f = d && d.files.find(x => x.path === this.selected);
    if (!f) { this.right.append(h('div', { class: 'diff-empty' }, d && d.files.length ? 'Select a file.' : 'Nothing to compare.')); return; }
    const { from, to, dots } = this.spec;
    const oldRef = dots === 3 ? (d.mergeBase || from) : from;
    const order = this.ordered();
    const idx = order.indexOf(f);
    const load = async () => {
      const q = to
        ? { mode: 'range', base: `${from}${dots === 2 ? '..' : '...'}${to}`, path: f.path, context: 4 }
        : { mode: 'base', base: oldRef, path: f.path, untracked: f.status === '?' ? 1 : 0, context: 4 };
      return (await api(`/api/git/diff?${qs(q)}`)).diff;
    };
    this.diff = new DiffView({
      title: '', load, commentable: true, ref: to || '', oldRef,
      modeKey: 'compareDiffMode', defaultMode: 'split', bare: true,
      onComment: async () => {
        // first comment in a compare view: make the active session review this comparison
        const s = S.session;
        if (s && !(s.compare && s.compare.from)) {
          await api('/api/session/update', { id: s.id, compare: this.spec });
          toast(`Session now reviews ${compareLabel(this.spec)}`, 'ok');
        }
      },
    });
    const head = h('div', { class: 'toolbar' },
      h('span', { class: `stc ${(ST[f.status] || [])[1] || ''}` }, (ST[f.status] || [f.status])[0]),
      h('span', { class: 'path grow mono', title: f.orig ? `${f.orig} → ${f.path}` : f.path }, f.orig ? `${f.orig} → ${f.path}` : f.path),
      h('span', { class: 'cmp-sides', title: `Left: ${from}${dots === 3 ? ` (merge base ${oldRef})` : ''}\nRight: ${to || 'working tree'}\nClick a line number to comment (right side = ${to || 'working tree'} line numbers)` },
        h('span', { class: 'del' }, (dots === 3 ? oldRef : from).slice(0, 12)), ' → ', h('span', { class: 'add' }, to || 'working tree')),
      h('button', { class: `btn small rv-btn ${reviewedState(f)}`, title: reviewedState(f) === 'yes' ? 'Marked as reviewed. Click to undo' : 'Mark as reviewed and go to the next file to review', onclick: guard(() => this.toggleReviewed(f)) },
        icon('check', 13), reviewedState(f) === 'yes' ? 'Reviewed' : reviewedState(f) === 'stale' ? 'Changed. Mark reviewed' : 'Mark reviewed'),
      h('button', { class: 'btn small', onclick: () => this.diff.toggleMode() }, 'Unified / Side by side'),
      h('button', { class: 'iconbtn', title: 'Previous file', disabled: idx <= 0, onclick: () => this.move(-1) }, icon('arrowUp')),
      h('button', { class: 'iconbtn', title: 'Next file', disabled: idx >= order.length - 1, onclick: () => this.move(1) }, icon('arrowDown')),
      !to && f.status !== 'D' ? h('button', { class: 'btn small', onclick: () => app.openFile(f.path) }, 'Open file') : null);
    this.right.append(head, this.diff.el);
    await this.diff.refresh();
  }
}

export function lastCompare() { return lsGet('lastCompare', null); }
export function rememberCompare(spec) { lsSet('lastCompare', spec); }
