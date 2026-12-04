// File explorer tree, quick-open and text search.

import { icon } from './icons.js';
import { openCommentCounts, openCommentsUnder, commentBadge } from './review.js';
import { h, api, S, app, toast, guard, clear, modal, confirmDlg, promptDlg, ctxMenu, dirname, basename, lsGet, lsSet, qs } from './util.js';

export class Explorer {
  constructor() {
    this.el = h('div', { class: 'col', style: { height: '100%', gap: '0' } });
    this.tree = h('div', { class: 'tree' });
    this.expanded = new Set(lsGet(this.key(), []));
    this.selected = null;
    this.el.append(h('div', { class: 'side-head' }, h('span', { class: 'grow ellipsis', title: '' }, 'Explorer'),
      h('button', { class: 'iconbtn', title: 'Open another folder… (Ctrl/Cmd+O)', onclick: () => openFolderDialog() }, icon('folder')),
      h('button', { class: 'iconbtn', title: 'New file', onclick: guard(() => this.create(this.targetDir(), false)) }, icon('plus')),
      h('button', { class: 'iconbtn', title: 'New folder', onclick: guard(() => this.create(this.targetDir(), true)) }, icon('folderPlus')),
      h('button', { class: 'iconbtn', title: 'Quick open (Ctrl/Cmd+P)', onclick: () => quickOpen() }, icon('search')),
      h('button', { class: 'iconbtn', title: 'Collapse all', onclick: () => { this.expanded.clear(); this.save(); this.render(); } }, icon('collapse')),
      h('button', { class: 'iconbtn', title: 'Refresh', onclick: guard(() => this.render()) }, icon('refresh'))),
    h('div', { class: 'side-body' }, this.tree));
  }

  key() { return `expanded:${S.state?.root || ''}`; }
  save() { lsSet(this.key(), [...this.expanded]); }
  resetForRoot() { this.expanded = new Set(lsGet(this.key(), [])); }

  targetDir() {
    if (!this.selected) return '';
    return this.selected.dir ? this.selected.path : dirname(this.selected.path);
  }

  statusMap() {
    const m = new Map();
    const dirs = new Set();
    for (const f of S.git?.files || []) {
      const l = f.conflict ? 'C' : f.work === '?' ? 'A' : (f.work !== ' ' ? f.work : f.index);
      m.set(f.path, l);
      let d = dirname(f.path);
      while (d) { dirs.add(d); d = dirname(d); }
    }
    return { m, dirs };
  }

  async render() {
    const st = this.tree.parentElement ? this.tree.parentElement.scrollTop : 0;
    const sm = this.statusMap();
    const frag = h('div');
    await this.renderDir('', 0, frag, sm);
    clear(this.tree).append(...frag.childNodes);
    this.updateCommentBadges();
    if (this.tree.parentElement) this.tree.parentElement.scrollTop = st;
  }

  async renderDir(path, depth, into, sm) {
    let entries;
    try { entries = await api(`/api/fs/list?path=${encodeURIComponent(path)}`); }
    catch (e) { into.append(h('div', { class: 'pad warn' }, e.message)); return; }
    const kids = await Promise.all(entries.map(async (e) => {
      const frag = h('div');
      if (e.dir && this.expanded.has(e.path)) await this.renderDir(e.path, depth + 1, frag, sm);
      return [e, frag];
    }));
    for (const [e, frag] of kids) {
      const st = sm.m.get(e.path);
      const row = h('div', {
        class: `tree-row ${e.ignored ? 'ignored' : ''} ${st ? 'st-' + st : ''} ${this.selected?.path === e.path ? 'selected' : ''}`,
        dataset: { path: e.path, dir: e.dir ? '1' : '' },
        style: { paddingLeft: (6 + depth * 14) + 'px' }, title: e.path,
        onclick: () => {
          this.select(e, row);
          if (e.dir) { if (this.expanded.has(e.path)) this.expanded.delete(e.path); else this.expanded.add(e.path); this.save(); this.render(); }
          else app.openFile(e.path);
        },
        oncontextmenu: (ev) => { ev.preventDefault(); this.select(e, row); this.menu(ev, e); },
      },
      h('span', { class: 'tw' }, e.dir ? (this.expanded.has(e.path) ? icon('chevronDown', 14) : icon('chevronRight', 14)) : ''),
      h('span', { class: 'nm' }, e.name),
      h('span', { class: 'cb' }),
      st ? h('span', { class: `st st-${st}` }, st) : (e.dir && sm.dirs.has(e.path) ? h('span', { class: 'st', style: { color: 'var(--yellow)' } }, '•') : null));
      into.append(row, ...frag.childNodes);
    }
  }

  /** Open-comment badges on files, and on folders whose comments are hidden (collapsed). Cheap: no re-listing. */
  updateCommentBadges() {
    const counts = openCommentCounts();
    for (const row of this.tree.querySelectorAll('.tree-row')) {
      const slot = row.querySelector(':scope > .cb');
      if (!slot) continue;
      const p = row.dataset.path;
      const b = row.dataset.dir
        ? (this.expanded.has(p) ? null : commentBadge(openCommentsUnder(counts, p), { folder: true }))
        : commentBadge(counts.get(p));
      slot.replaceChildren(...(b ? [b] : []));
    }
  }

  select(e, row) {
    this.selected = e;
    this.tree.querySelectorAll('.tree-row.selected').forEach(x => x.classList.remove('selected'));
    row.classList.add('selected');
  }

  revealPath(path) {
    let d = dirname(path);
    let changed = false;
    while (d) { if (!this.expanded.has(d)) { this.expanded.add(d); changed = true; } d = dirname(d); }
    this.selected = { path, dir: false };
    if (changed) this.save();
    this.render();
  }

  menu(ev, e) {
    const dir = e.dir ? e.path : dirname(e.path);
    ctxMenu(ev.clientX, ev.clientY, [
      !e.dir ? { label: 'Open', action: () => app.openFile(e.path) } : null,
      !e.dir ? { label: 'Open changes (diff vs HEAD)', action: () => app.openDiff({ mode: 'auto', path: e.path }) } : null,
      { label: 'New file…', action: () => this.create(dir, false) },
      { label: 'New folder…', action: () => this.create(dir, true) },
      '-',
      { label: 'Rename / move…', action: () => this.rename(e) },
      { label: 'Delete…', danger: true, action: () => this.remove(e) },
      '-',
      { label: 'Copy relative path', action: () => navigator.clipboard.writeText(e.path) },
      { label: 'Copy absolute path', action: () => navigator.clipboard.writeText(`${S.state.root}/${e.path}`) },
    ]);
  }

  async create(dir, isDir) {
    const name = await promptDlg(isDir ? 'New folder' : 'New file', `In ${dir || '(project root)'}`, '', { placeholder: isDir ? 'folder name' : 'file name (can include sub/dirs)' });
    if (!name || !name.trim()) return;
    const path = dir ? `${dir}/${name.trim()}` : name.trim();
    await api('/api/fs/create', { path, dir: isDir });
    if (dir) this.expanded.add(dir);
    this.save();
    await this.render();
    if (!isDir) app.openFile(path);
  }

  async rename(e) {
    const to = await promptDlg('Rename / move', 'New path (relative to project root)', e.path);
    if (!to || to.trim() === e.path) return;
    await api('/api/fs/rename', { from: e.path, to: to.trim() });
    app.closeTab(`file:${e.path}`);
    await this.render();
  }

  async remove(e) {
    if (!await confirmDlg('Delete', `Permanently delete ${e.dir ? 'folder' : 'file'} "${e.path}"${e.dir ? ' and everything inside it' : ''}? This cannot be undone.`, { okLabel: 'Delete', danger: true })) return;
    await api('/api/fs/delete', { path: e.path });
    app.closeTab(`file:${e.path}`);
    await this.render();
    app.refreshGit();
  }
}

// ------------------------------------------------------------------ quick open

let filesCache = null;
export function invalidateFiles() { filesCache = null; }

function fuzzy(q, s) {
  // subsequence match, score favours basename + contiguous runs
  let qi = 0, score = 0, last = -2, pos = [];
  const ls = s.toLowerCase();
  for (let i = 0; i < ls.length && qi < q.length; i++) {
    if (ls[i] === q[qi]) { score += (i === last + 1 ? 5 : 1); pos.push(i); last = i; qi++; }
  }
  if (qi < q.length) return null;
  const base = s.lastIndexOf('/') + 1;
  if (pos[0] >= base) score += 10;
  score -= s.length / 100;
  return { score, pos };
}

export async function quickOpen() {
  if (!filesCache) filesCache = await api('/api/fs/files');
  const input = h('input', { type: 'text', placeholder: 'File name (append :line to jump, e.g. main.rs:42)', autofocus: true });
  const list = h('div', { class: 'qo-list' });
  let items = [], sel = 0;
  const draw = () => {
    let q = input.value.trim();
    const m = /:(\d+)$/.exec(q);
    if (m) q = q.slice(0, -m[0].length);
    const lq = q.toLowerCase();
    items = (lq ? filesCache.map(f => ({ f, r: fuzzy(lq, f) })).filter(x => x.r).sort((a, b) => b.r.score - a.r.score) : filesCache.slice(0, 200).map(f => ({ f, r: { pos: [] } }))).slice(0, 100);
    sel = Math.min(sel, Math.max(0, items.length - 1));
    clear(list);
    items.forEach((it, i) => {
      const name = basename(it.f);
      const base = it.f.length - name.length;
      const nameEl = h('span');
      for (let k = 0; k < name.length; k++) nameEl.append(it.r.pos.includes(base + k) ? h('b', null, name[k]) : name[k]);
      list.append(h('div', { class: `qo-item ${i === sel ? 'sel' : ''}`, onclick: () => pick(i) }, nameEl, h('span', { class: 'd' }, dirname(it.f))));
    });
    list.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
  };
  const pick = (i) => {
    const it = items[i];
    if (!it) return;
    const m = /:(\d+)$/.exec(input.value.trim());
    md.close();
    app.openFile(it.f, m ? +m[1] : 0);
  };
  input.addEventListener('input', () => { sel = 0; draw(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { sel = Math.min(items.length - 1, sel + 1); draw(); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { sel = Math.max(0, sel - 1); draw(); e.preventDefault(); }
    else if (e.key === 'Enter') { e.preventDefault(); pick(sel); }
  });
  const md = modal({ title: 'Go to file', body: [input, list] });
  draw();
}

// ------------------------------------------------------------------ search

export class SearchView {
  constructor() {
    this.el = h('div', { class: 'col', style: { height: '100%', gap: '0' } });
    this.input = h('input', { type: 'text', placeholder: 'Search text in files (Enter)', onkeydown: (e) => { if (e.key === 'Enter') guard(() => this.run())(); } });
    this.caseCb = h('input', { type: 'checkbox' });
    this.results = h('div', { class: 'search-res' });
    this.el.append(h('div', { class: 'side-head' }, h('span', { class: 'grow' }, 'Search')),
      h('div', { class: 'pad col' }, this.input, h('label', { class: 'chk' }, this.caseCb, 'Match case')),
      h('div', { class: 'side-body' }, this.results));
  }
  focus() { this.input.focus(); this.input.select(); }
  async run() {
    const q = this.input.value;
    clear(this.results);
    if (!q) return;
    const hits = await api(`/api/fs/search?${qs({ q, case: this.caseCb.checked ? 1 : 0 })}`);
    if (!hits.length) { this.results.append(h('div', { class: 'pad muted' }, 'No results.')); return; }
    let cur = null;
    const lq = this.caseCb.checked ? q : q.toLowerCase();
    for (const r of hits) {
      if (r.path !== cur) { cur = r.path; this.results.append(h('div', { class: 'file' }, r.path)); }
      const t = r.text.trim();
      const idx = (this.caseCb.checked ? t : t.toLowerCase()).indexOf(lq);
      this.results.append(h('div', { class: 'hit', title: t, onclick: () => app.openFile(r.path, r.line) }, h('span', { class: 'n' }, r.line),
        idx >= 0 ? [t.slice(0, idx), h('mark', null, t.slice(idx, idx + q.length)), t.slice(idx + q.length)] : t));
    }
    if (hits.length >= 2000) this.results.append(h('div', { class: 'pad muted' }, 'Showing the first 2000 matches.'));
  }
}

// ------------------------------------------------------------------ open another project folder

export async function openFolderDialog() {
  let cur = null;
  const pathIn = h('input', { type: 'text', class: 'grow mono', spellcheck: 'false', placeholder: 'Type or paste a folder path and press Enter',
    onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); go(pathIn.value); } } });
  const hiddenCb = h('input', { type: 'checkbox', onchange: () => cur && go(cur.path) });
  const list = h('div', { class: 'fp-list' });
  const recentEl = h('div');
  const openBtnLabel = h('span', null, 'Open this folder');

  // a project opens in its own browser tab (this one keeps its project); an open one is brought forward
  const doOpen = async (p) => {
    const r = await api('/api/projects/open', { path: p });
    dlg.close();
    await app.refreshProjects();
    if (r.id === S.pid) toast(`${r.name} is the project of this tab`, 'info');
    else app.openProjectTab(r.id);
  };
  const row = (name, path, repo, ic) => h('div', { class: `fp-row ${repo ? 'repo' : ''}`, title: path, onclick: () => go(path) },
    icon(ic || (repo ? 'branch' : 'folder'), 15), h('span', { class: 'ellipsis' }, name),
    repo ? h('span', { class: 'badge blue tag' }, 'git') : null);

  const go = guard(async (p) => {
    const r = await api(`/api/browse?${qs({ path: p || '', hidden: hiddenCb.checked ? 1 : 0 })}`);
    cur = r;
    pathIn.value = r.path;
    openBtnLabel.textContent = `Open ${basename(r.path.replace(/[\\/]+$/, '')) || r.path}`;
    clear(list);
    if (r.parent) list.append(row('..', r.parent, false, 'arrowUp'));
    for (const e of r.entries) list.append(row(e.name, e.path, e.repo));
    if (!r.entries.length) list.append(h('div', { class: 'pad muted' }, 'No sub-folders.'));
    list.scrollTop = 0;
  });

  const drawRecent = (items) => {
    clear(recentEl);
    const shown = items.filter(x => !x.current);
    if (!shown.length) return;
    recentEl.append(h('div', { class: 'field' }, h('span', null, 'Recent projects'),
      h('div', { class: 'fp-list', style: { height: 'auto', maxHeight: '170px' } }, shown.map(x =>
        h('div', { class: 'fp-row repo', title: x.path, style: { opacity: x.exists ? 1 : .45 }, onclick: () => x.exists && guard(doOpen)(x.path) },
          icon('history', 15), h('span', null, x.name), h('span', { class: 'muted ellipsis grow', style: { fontSize: '11.5px' } }, x.path),
          h('button', { class: 'iconbtn', title: 'Remove from recent', onclick: guard(async (e) => { e.stopPropagation(); drawRecent(await api('/api/recent/remove', { path: x.path })); }) }, icon('x', 14)))))));
  };

  const dlg = modal({
    title: 'Open folder as a project',
    wide: true,
    body: [
      recentEl,
      h('div', { class: 'field' }, h('span', null, 'Browse'),
        h('div', { class: 'row' },
          h('button', { class: 'iconbtn', title: 'Parent folder', onclick: () => cur && cur.parent && go(cur.parent) }, icon('arrowUp')),
          h('button', { class: 'iconbtn', title: 'Home folder', onclick: () => go('') }, icon('folder')),
          pathIn,
          h('label', { class: 'chk' }, hiddenCb, 'hidden'))),
      list,
      h('div', { class: 'hint' }, 'Click a folder to go into it, then open it. Opening a folder inside a git repository opens the repository root. It opens in its own browser tab; this project and its running agents stay as they are.'),
    ],
    buttons: [{ label: 'Cancel' }, { label: openBtnLabel, primary: true, onClick: async () => { if (cur) await doOpen(cur.path); return false; } }],
  });
  api('/api/recent').then(drawRecent).catch(() => {});
  const start = await api(`/api/browse?${qs({ path: S.state.home })}`).catch(() => null);
  go(start ? (start.parent || start.path) : '');
}
