// Main application shell: layout, tabs, sidebar views, live events, shortcuts.

import { icon as svgIcon } from './icons.js';
import { h, api, S, app, toast, guard, clear, debounce, lsGet, lsSet, qs, basename, confirmDlg, errToast, ctxMenu } from './util.js';
import { TermPanel } from './term.js';
import { Explorer, SearchView, quickOpen, invalidateFiles, openFolderDialog } from './explorer.js';
import { FileEditor } from './editor.js';
import { DiffView } from './diff.js';
import { GitPanel, BranchesView, CommitView, refreshGitStatus, worktreeDialog, addWorktreeDialog } from './git.js';
import { ReviewPanel, HistoryPanel, SessionView, loadActiveSession, runAction, setActive } from './review.js';
import { SettingsView, reviewProjectSettings } from './settings.js';
import { SteeringPanel } from './steering.js';
import { CompareView, rememberCompare } from './compare.js';
import { compareLabel, openCommentCounts, commentBadge, markCompareSelection } from './review.js';
import { ACTIONS, actionFor, pretty } from './keys.js';

let views = {};
let currentView = lsGet('view', 'explorer');

// ------------------------------------------------------------------ editor groups (split view)
//
// The editor area holds 1..4 groups laid out side by side ("row") or stacked
// ("column"). Each group has its own tab bar. Tabs are records:
//   { id, title, el, pane, tabEl, obj, onShow, beforeClose, reopen, group }
// `id` identifies the content (e.g. "file:src/a.ts"); the same id may be open
// in several groups. `reopen()` opens another copy in the focused group (used by split).

const MAX_GROUPS = 4;
const groups = [];
let focused = null;
let orientation = 'row';
const editorsEl = () => document.getElementById('editors');
const welcomeEl = h('div', { class: 'empty-state', id: 'welcome' });

function allTabs() { return groups.flatMap(g => [...g.tabs.values()]); }
function tabsById(id) { return allTabs().filter(t => t.id === id); }
function activeRec() { return focused && focused.active; }

function makeGroup() {
  const g = { tabs: new Map(), active: null, size: 1 };
  g.listEl = h('div', { class: 'etab-list' });
  g.emptyEl = h('div', { class: 'egroup-empty' });
  g.contentEl = h('div', { class: 'econtent' }, g.emptyEl);
  g.closeBtn = h('button', { class: 'iconbtn', title: 'Close this group', onclick: (e) => { e.stopPropagation(); guard(() => closeGroup(g))(); } }, svgIcon('x', 15));
  g.el = h('div', { class: 'egroup', onmousedown: () => focusGroup(g) },
    h('div', { class: 'etabs' }, g.listEl,
      h('div', { class: 'etab-actions' },
        h('button', { class: 'iconbtn', title: 'Split right', onclick: (e) => { e.stopPropagation(); focusGroup(g); guard(() => splitActive('row'))(); } }, svgIcon('splitRight', 15)),
        h('button', { class: 'iconbtn', title: 'Split down', onclick: (e) => { e.stopPropagation(); focusGroup(g); guard(() => splitActive('column'))(); } }, svgIcon('splitDown', 15)),
        g.closeBtn)),
    g.contentEl);
  return g;
}

function layoutGroups() {
  const root = editorsEl();
  root.classList.toggle('column', orientation === 'column');
  clear(root);
  groups.forEach((g, i) => {
    if (i > 0) root.append(groupSash(i));
    g.el.style.flex = `${g.size} 1 0`;
    g.closeBtn.style.display = groups.length > 1 ? '' : 'none';
    root.append(g.el);
    updateEmpty(g);
  });
  for (const g of groups) g.el.classList.toggle('focused', g === focused && groups.length > 1);
}

function groupSash(i) {
  const sash = h('div', { class: `sash gsash ${orientation === 'row' ? 'sash-v' : 'sash-h'}` });
  sash.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const a = groups[i - 1], b = groups[i];
    const ra = a.el.getBoundingClientRect(), rb = b.el.getBoundingClientRect();
    const horizontal = orientation === 'row';
    const start = horizontal ? ra.left : ra.top;
    const total = horizontal ? ra.width + rb.width : ra.height + rb.height;
    const sum = a.size + b.size;
    sash.classList.add('drag');
    const mm = (ev) => {
      const pos = (horizontal ? ev.clientX : ev.clientY) - start;
      const frac = Math.max(0.1, Math.min(0.9, pos / total));
      a.size = sum * frac; b.size = sum * (1 - frac);
      a.el.style.flex = `${a.size} 1 0`; b.el.style.flex = `${b.size} 1 0`;
    };
    const mu = () => { sash.classList.remove('drag'); document.removeEventListener('mousemove', mm); document.removeEventListener('mouseup', mu); persistTabs(); app.terms.refit(); };
    document.addEventListener('mousemove', mm);
    document.addEventListener('mouseup', mu);
  });
  return sash;
}

function updateEmpty(g) {
  const empty = g.tabs.size === 0;
  g.emptyEl.style.display = empty ? '' : 'none';
  if (!empty) return;
  clear(g.emptyEl);
  if (groups.length === 1) g.emptyEl.append(welcomeEl);
  else g.emptyEl.append(h('div', { class: 'empty-state' }, h('div', { class: 'muted' }, 'Empty group'),
    h('div', { class: 'hint' }, 'Click here, then open a file (explorer, Go to file, search) to show it in this group.')));
}

function focusGroup(g) {
  if (!g || focused === g) return;
  focused = g;
  for (const x of groups) x.el.classList.toggle('focused', x === g && groups.length > 1);
}

function addGroup(after) {
  const g = makeGroup();
  const i = after ? groups.indexOf(after) + 1 : groups.length;
  g.size = after ? after.size / 2 : 1;
  if (after) after.size = after.size / 2;
  groups.splice(i, 0, g);
  return g;
}

function removeGroup(g) {
  const i = groups.indexOf(g);
  if (i < 0 || groups.length === 1) return;
  groups.splice(i, 1);
  const neighbour = groups[Math.max(0, i - 1)];
  neighbour.size += g.size;
  if (focused === g) focused = neighbour;
  layoutGroups();
  persistTabs();
  setTimeout(() => app.terms.refit(), 30);
}

function openTab({ id, title, icon, tooltip, el, obj, onShow, beforeClose, reopen }, group = focused) {
  const existing = group.tabs.get(id);
  if (existing) { activateTab(existing); return existing; }
  const pane = h('div', { class: 'tabpane' }, el);
  group.contentEl.appendChild(pane);
  const t = { id, title, el, pane, obj, onShow, beforeClose, reopen, group };
  t.tabEl = h('div', { class: 'tab', title: tooltip || title, onclick: () => activateTab(t), onauxclick: (e) => { if (e.button === 1) closeTabRec(t); },
    oncontextmenu: (e) => { e.preventDefault(); tabMenu(e, t); } },
  icon ? h('span', { class: 'tic' }, svgIcon(icon, 14)) : null, h('span', { class: 't' }, title),
  h('button', { class: 'x', title: 'Close', onclick: (e) => { e.stopPropagation(); closeTabRec(t); } }, '×'));
  group.listEl.appendChild(t.tabEl);
  group.tabs.set(id, t);
  activateTab(t);
  persistTabs();
  if (obj instanceof FileEditor) setTimeout(() => app.updateCommentBadges(), 0);
  return t;
}

function activateTab(t) {
  const g = t.group;
  for (const v of g.tabs.values()) { v.pane.classList.toggle('active', v === t); v.tabEl.classList.toggle('active', v === t); }
  g.active = t;
  focusGroup(g);
  updateEmpty(g);
  t.tabEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  t.onShow && t.onShow();
}

async function closeTabRec(t, { removeEmptyGroup = true } = {}) {
  if (t.beforeClose && !(await t.beforeClose())) return false;
  const g = t.group;
  t.pane.remove(); t.tabEl.remove();
  g.tabs.delete(t.id);
  if (g.active === t) {
    g.active = null;
    const last = [...g.tabs.values()].pop();
    if (last) activateTab(last);
  }
  updateEmpty(g);
  if (removeEmptyGroup && !g.tabs.size && groups.length > 1) removeGroup(g);
  persistTabs();
  return true;
}

/** Close every open copy of a tab id (e.g. after deleting a file). */
async function closeTab(id) {
  for (const t of tabsById(id)) await closeTabRec(t);
}

async function closeGroup(g) {
  for (const t of [...g.tabs.values()]) if (!(await closeTabRec(t, { removeEmptyGroup: false }))) return;
  if (groups.length > 1) removeGroup(g);
}

/** Split the focused group: open a copy of its active tab in a new group to the right/below. */
async function splitActive(dir) {
  if (groups.length >= MAX_GROUPS) { toast(`At most ${MAX_GROUPS} editor groups`, 'warn'); return; }
  const src = focused;
  const t = src.active;
  if (groups.length === 1 || orientation !== dir) orientation = dir;
  const g = addGroup(src);
  layoutGroups();
  focusGroup(g);
  if (t) {
    if (t.reopen) await t.reopen();
    else moveTab(t, g);
  }
  persistTabs();
  setTimeout(() => app.terms.refit(), 30);
}

function moveTab(t, target) {
  if (!target || target === t.group) return;
  const src = t.group;
  if (target.tabs.has(t.id)) { closeTabRec(t); activateTab(target.tabs.get(t.id)); return; }
  src.tabs.delete(t.id);
  if (src.active === t) { src.active = null; const last = [...src.tabs.values()].pop(); if (last) activateTab(last); }
  t.group = target;
  target.tabs.set(t.id, t);
  target.listEl.appendChild(t.tabEl);
  target.contentEl.appendChild(t.pane);
  activateTab(t);
  updateEmpty(src);
  if (!src.tabs.size && groups.length > 1) removeGroup(src);
  persistTabs();
}

function moveToNextGroup(t = activeRec()) {
  if (!t) return;
  let i = groups.indexOf(t.group) + 1;
  if (i >= groups.length) {
    if (groups.length >= MAX_GROUPS) i = 0;
    else { addGroup(t.group); layoutGroups(); }
  }
  moveTab(t, groups[i]);
}

function tabMenu(e, t) {
  const others = [...t.group.tabs.values()].filter(x => x !== t);
  ctxMenu(e.clientX, e.clientY, [
    { label: 'Close', action: () => closeTabRec(t) },
    others.length ? { label: 'Close others', action: async () => { for (const x of others) if (!(await closeTabRec(x))) return; } } : null,
    '-',
    { label: 'Split right', action: () => { activateTab(t); return splitActive('row'); } },
    { label: 'Split down', action: () => { activateTab(t); return splitActive('column'); } },
    { label: groups.length > 1 ? 'Move to next group' : 'Move to new group', action: () => moveToNextGroup(t) },
    groups.length > 1 ? { label: `Switch layout to ${orientation === 'row' ? 'stacked' : 'side by side'}`, action: () => { orientation = orientation === 'row' ? 'column' : 'row'; layoutGroups(); persistTabs(); } } : null,
    t.obj instanceof FileEditor ? '-' : null,
    t.obj instanceof FileEditor ? { label: 'Copy path', action: () => navigator.clipboard.writeText(t.obj.path) } : null,
  ]);
}

function persistTabs() {
  if (!S.state) return;
  lsSet(`layout:${S.state.home}`, {
    orientation,
    focused: groups.indexOf(focused),
    groups: groups.map(g => ({
      size: g.size,
      files: [...g.tabs.values()].filter(t => t.obj instanceof FileEditor).map(t => t.obj.path),
      active: g.active && g.active.obj instanceof FileEditor ? g.active.obj.path : null,
    })),
  });
}

async function restoreLayout() {
  let saved = lsGet(`layout:${S.state.home}`, null);
  if (!saved) saved = { orientation: 'row', groups: [{ size: 1, files: lsGet(`tabs:${S.state.home}`, []) }] };
  orientation = saved.orientation === 'column' ? 'column' : 'row';
  const specs = (saved.groups || []).filter((x, i) => i === 0 || (x.files || []).length).slice(0, MAX_GROUPS);
  for (let i = 1; i < specs.length; i++) addGroup();
  specs.forEach((spec, i) => { groups[i].size = spec.size || 1; });
  layoutGroups();
  for (let i = 0; i < specs.length; i++) {
    focusGroup(groups[i]);
    for (const p of specs[i].files || []) await app.openFile(p).catch(() => {});
    const act = specs[i].active && groups[i].tabs.get(`file:${specs[i].active}`);
    if (act) activateTab(act);
  }
  // drop groups whose files no longer exist
  for (const g of [...groups]) if (!g.tabs.size && groups.length > 1) removeGroup(g);
  focusGroup(groups[Math.min(Math.max(0, saved.focused || 0), groups.length - 1)]);
}

app.closeTab = closeTab;
app.markTabDirty = (obj, d) => { for (const t of allTabs()) if (t.obj === obj) t.tabEl.classList.toggle('dirty', d); };
// views of the same file in different groups stay in sync
app.onFileEdited = (path, editor) => {
  for (const t of tabsById(`file:${path}`)) if (t.obj !== editor) t.obj.syncFrom(editor);
};
app.onFileSaved = (path, editor) => {
  for (const t of tabsById(`file:${path}`)) if (t.obj !== editor) t.obj.syncFrom(editor);
};
app.splitEditor = (dir) => splitActive(dir === 'down' ? 'column' : 'row');

app.openFile = async (path, line, endLine) => {
  const id = `file:${path}`;
  const here = focused.tabs.get(id);
  if (here) {
    activateTab(here);
    if (line) here.obj.goto(line, endLine);
    return;
  }
  const ed = new FileEditor(path);
  const t = openTab({
    id, title: basename(path), tooltip: path, icon: 'file', el: ed.el, obj: ed,
    onShow: () => { ed.checkDisk(); setTimeout(() => { ed.syncScroll(); ed.scheduleRender && ed.scheduleRender(); }, 0); },
    beforeClose: async () => !ed.dirty || tabsById(id).length > 1 || confirmDlg('Unsaved changes', `${path} has unsaved changes. Close and discard them?`, { okLabel: 'Discard', danger: true }),
    reopen: () => app.openFile(path, ed.currentLines ? ed.currentLines()[0] : 0),
  });
  try {
    await ed.load(line, endLine);
    const other = tabsById(id).find(x => x.obj !== ed);
    if (other) ed.syncFrom(other.obj); // show unsaved edits from another view
  } catch (e) { errToast(e); closeTabRec(t); }
};

app.openDiff = async (opts = {}) => {
  let { mode = 'auto', path = '', base = '', untracked = false, title } = opts;
  if (mode === 'auto') {
    const f = (S.git?.files || []).find(x => x.path === path);
    if (f && f.work === '?') { mode = 'working'; untracked = true; }
    else mode = 'head';
  }
  const id = `diff:${mode}:${base}:${path}:${untracked ? 1 : 0}`;
  const here = focused.tabs.get(id);
  if (here) { activateTab(here); here.obj.refresh().catch(errToast); return; }
  const labels = { working: 'working tree', staged: 'staged', head: 'vs HEAD', base: `vs ${base}`, range: base };
  const dv = new DiffView({
    title: title || `${path || 'All changes'} — ${labels[mode] || mode}`,
    commentable: mode !== 'range',
    load: async () => (await api(`/api/git/diff?${qs({ mode, path, base, untracked: untracked ? 1 : 0, context: 3 })}`)).diff,
  });
  openTab({ id, title: `Δ ${path ? basename(path) : (title || 'changes')}`, tooltip: title || path, el: dv.el, obj: dv, onShow: () => {},
    reopen: () => app.openDiff({ mode, path, base, untracked, title }) });
  dv.refresh().catch(errToast);
};

/** Compare view: B (`to`, '' = working tree) against A (`from`). */
app.openCompare = async (spec = {}, path = '') => {
  // reuse an open compare tab for the same comparison (focused group first)
  const same = [...focused.tabs.values(), ...allTabs()].find(t => t.obj instanceof CompareView && compareLabel(t.obj.spec) === compareLabel({ dots: 3, ...spec }));
  if (same) {
    activateTab(same);
    if (path && path !== same.obj.selected) { same.obj.selected = path; same.obj.renderList(); await same.obj.showFile(); }
    return;
  }
  if (S.session && S.sessionCompare === undefined) await views.review.refreshChanges().catch(() => {});  // which comparison the session reviews
  const v = new CompareView({ ...spec, path });
  const t = openTab({ id: `compare:${Math.random().toString(36).slice(2)}`, title: v.title(), tooltip: 'Compare', icon: 'diff', el: v.el, obj: v,
    reopen: () => app.openCompare({ ...v.spec }, v.selected) });
  v.tabRec = t;
  try {
    await v.refresh(); rememberCompare(v.spec); t.tabEl.querySelector('.t').textContent = v.title();
    if (v.usesSidebar() && (currentView !== 'review' || document.getElementById('sidebar').classList.contains('hidden'))) app.showView('review');  // its file list lives there
  } catch (e) { errToast(e); }
};
/**
 * ← / → on a comment: the previous / next comment of the session, in any file (order: file, then line).
 * Walks the active comments (open, needs triage, accepted) plus the one it starts from; wraps around.
 */
app.gotoSessionComment = async (c, delta) => {
  const active = ['open', 'pending', 'accepted'];
  const all = (S.session?.comments || []).filter(x => x.file && (x.id === c.id || active.includes(x.status)))
    .sort((a, b) => a.file.localeCompare(b.file) || (a.side === 'old') - (b.side === 'old') || (a.line || 0) - (b.line || 0) || (a.created || '').localeCompare(b.created || ''));
  const i = all.findIndex(x => x.id === c.id);
  if (i < 0) return;
  // skip comments on files that are gone (and not shown as deleted in the session's changes)
  const changed = new Set((views.review.changes?.files || []).map(f => f.path));
  for (let k = 1; k < all.length; k++) {
    const n = all[(i + k * delta + k * all.length) % all.length];
    if (!changed.has(n.file)) {
      const st = await api(`/api/fs/stat?${qs({ path: n.file })}`).catch(() => ({ exists: false }));
      if (!st.exists) continue;
    }
    await app.revealComment(n);
    return;
  }
  toast('No other open comments', 'info', 1500);
};

/** Open the file of comment `c` and bring the comment into view: in the compare view when the file is part of the session's changes (unless a file editor is in front), else in the editor. */
app.revealComment = async (c) => {
  const front = activeRec()?.obj;
  const spec = S.sessionCompare;
  const inChanges = spec && (views.review.changes?.files || []).some(f => f.path === c.file);
  if (inChanges && !(front instanceof FileEditor)) {
    await app.openCompare(spec, c.file);
    const cv = activeRec()?.obj;
    if (cv instanceof CompareView && await cv.revealComment(c.file, c.id)) return;
  }
  await app.openFile(c.file, c.side === 'old' ? 0 : c.line, c.endLine);
  const ed = activeEditor();
  if (ed && ed.path === c.file) ed.revealComment(c);
};

/** The Review panel learned (or changed) the session's comparison: compare tabs decide again where their file list goes. */
app.syncCompareTabs = () => { for (const t of allTabs()) if (t.obj instanceof CompareView) { t.obj.syncLayout(); markCompareSelection(t.obj.spec, t.obj.selected); } };
app.updateCompareTab = (v) => { if (v.tabRec) v.tabRec.tabEl.querySelector('.t').textContent = v.title(); rememberCompare(v.spec); };

/** Make the active review session review this comparison (creating one if needed) and run Review. */
app.reviewCompare = async (spec) => {
  if (!spec || !spec.from) { toast('Choose what to compare first', 'warn'); return; }
  const s = S.session;
  if (!s || s.status === 'closed' || s.kind === 'adapt') {
    const created = await api('/api/session/new', { kind: 'review', title: `Review ${spec.to || S.state.branch} vs ${spec.from}`, compare: spec });
    await setActive(created.id);
  } else if (compareLabel(s.compare) !== compareLabel(spec)) {
    await api('/api/session/update', { id: s.id, compare: spec });
    await loadActiveSession();
    toast(`Session now reviews ${compareLabel(spec)}`, 'ok');
  }
  await runAction('review');
};

app.openSession = (sid) => {
  const id = `session:${sid}`;
  const here = focused.tabs.get(id);
  if (here) { activateTab(here); here.obj.refresh().catch(errToast); return; }
  const v = new SessionView(sid);
  const t = openTab({ id, title: 'Session', icon: 'history', el: v.el, obj: v, reopen: () => app.openSession(sid) });
  v.refresh().then(() => { if (v.s) t.tabEl.querySelector('.t').textContent = v.s.title; }).catch(errToast);
};

app.openCommit = (hash, subject) => {
  const id = `commit:${hash}`;
  const here = focused.tabs.get(id);
  if (here) { activateTab(here); return; }
  const v = new CommitView(hash);
  openTab({ id, title: hash.slice(0, 8), tooltip: subject, icon: 'commit', el: v.el, obj: v, reopen: () => app.openCommit(hash, subject) });
  v.refresh().catch(errToast);
};

app.openBranches = () => {
  const id = 'branches';
  const here = focused.tabs.get(id);
  if (here) { activateTab(here); here.obj.refresh().catch(errToast); return; }
  const v = new BranchesView();
  openTab({ id, title: 'Branches & graph', icon: 'branch', el: v.el, obj: v, reopen: () => app.openBranches() });
  v.refresh().catch(errToast);
};

app.openSettings = () => {
  const id = 'settings';
  const any = tabsById(id)[0];
  if (any) { activateTab(any); return; }
  const v = new SettingsView();
  openTab({ id, title: 'Settings', icon: 'settings', el: v.el, obj: v,
    beforeClose: async () => !v.dirty || confirmDlg('Unsaved settings', 'Discard unsaved settings changes?', { danger: true, okLabel: 'Discard' }) });
  v.refresh().catch(errToast);
};

app.reloadOpenFiles = async () => {
  for (const t of allTabs()) {
    if (t.obj instanceof FileEditor) {
      try { await t.obj.reload(false); } catch { closeTabRec(t); }
    } else if (t.obj instanceof DiffView || t.obj instanceof BranchesView) {
      t.obj.refresh().catch(() => {});
    }
  }
};

// ------------------------------------------------------------------ sidebar views

function buildActivity() {
  const bar = document.getElementById('activity');
  const items = [
    ['explorer', 'files', 'Explorer (files)'],
    ['search', 'search', 'Search in files (Ctrl/Cmd+Shift+F)'],
    ['git', 'branch', 'Source control'],
    ['review', 'review', 'Review session & comments'],
    ['history', 'history', 'Sessions history & adapt'],
    ['steering', 'compass', 'Steering & prompts'],
  ];
  for (const [k, ic, t] of items) {
    bar.append(h('button', { 'data-view': k, title: t, onclick: () => app.showView(k, true) }, svgIcon(ic, 20), h('span', { class: 'count', style: { display: 'none' } })));
  }
  bar.append(h('div', { class: 'spacer' }), h('button', { title: 'Settings', onclick: () => app.openSettings() }, svgIcon('settings', 20)));
}

app.showView = (k, toggle = false) => {
  const side = document.getElementById('sidebar');
  if (toggle && k === currentView && !side.classList.contains('hidden')) {
    side.classList.add('hidden');
    document.getElementById('sash-side').style.display = 'none';
    lsSet('sideHidden', true);
    updateActivity();
    setTimeout(() => app.terms.refit(), 50);
    return;
  }
  side.classList.remove('hidden');
  document.getElementById('sash-side').style.display = '';
  lsSet('sideHidden', false);
  currentView = k;
  lsSet('view', k);
  clear(side).append(views[k].el);
  updateActivity();
  if (k === 'explorer') views.explorer.render().catch(errToast);
  if (k === 'git') views.git.render();
  if (k === 'review') views.review.render().catch(errToast);
  if (k === 'history') views.history.render().catch(errToast);
  if (k === 'steering') views.steering.render().catch(errToast);
  if (k === 'search') views.search.focus();
  setTimeout(() => app.terms.refit(), 50);
};

function updateActivity() {
  const hidden = document.getElementById('sidebar').classList.contains('hidden');
  document.querySelectorAll('#activity button[data-view]').forEach(b => b.classList.toggle('active', !hidden && b.dataset.view === currentView));
  const setCount = (v, n) => {
    const c = document.querySelector(`#activity button[data-view="${v}"] .count`);
    if (c) { c.textContent = n > 99 ? '99+' : String(n); c.style.display = n ? '' : 'none'; }
  };
  setCount('git', (S.git?.files || []).length);
  setCount('review', (S.session?.comments || []).filter(c => c.status === 'open' || c.status === 'pending').length);
}

// ------------------------------------------------------------------ top bar & status bar

function renderTopbar() {
  const tb = clear(document.getElementById('topbar'));
  const st = S.state;
  const wt = h('select', { title: 'Worktree', onchange: guard(async (e) => {
    const v = e.target.value;
    e.target.value = st.root;
    if (v === '__new') return addWorktreeDialog();
    if (v === '__manage') return worktreeDialog();
    if (v !== st.root) await app.switchWorktree(v);
  }) });
  for (const w of st.worktrees || []) {
    wt.append(h('option', { value: w.path, selected: w.path === st.root }, `${w.branch || (w.detached ? 'detached ' + w.head : '?')} — ${basename(w.path)}`));
  }
  if (!(st.worktrees || []).length) wt.append(h('option', { value: st.root }, basename(st.root)));
  if (st.isRepo) wt.append(h('option', { value: '__new' }, 'New worktree…'), h('option', { value: '__manage' }, 'Manage worktrees…'));
  const s = S.session;
  tb.append(
    h('span', { class: 'brand' }, 'agentdesk'),
    projectStrip(),
    st.isRepo ? wt : null,
    h('span', { class: `session-pill ${s ? '' : 'none'}`, title: 'Active session — click to open', onclick: () => app.showView('review') },
      svgIcon(s ? 'review' : 'dot', 13), s ? `${s.kind}: ${s.title}` : 'no active session'),
    h('span', { class: 'grow' }),
    h('button', { class: 'btn review', title: 'Run the review agent with your comments', onclick: guard(() => runAction('review')) }, svgIcon('play', 14), 'Review'),
    h('button', { class: 'btn fix', title: 'Ask the agent to fix open comments / accepted findings', onclick: guard(() => runAction('fix')) }, svgIcon('pencil', 14), 'Fix'),
    h('button', { class: 'btn impl', title: 'Start an implementation session', onclick: guard(() => runAction('implement')) }, svgIcon('zap', 14), 'Implement'),
    h('button', { class: 'btn adapt', title: 'Suggest steering improvements from the last sessions', onclick: guard(() => runAction('adapt')) }, svgIcon('sparkles', 14), 'Adapt'));
}

// ------------------------------------------------------------------ projects (one per browser tab)

/** Open projects as tabs: this one highlighted; another one focuses (or opens) its own browser tab. */
function projectStrip() {
  const list = S.projects?.projects || [{ id: S.pid, name: S.state.homeName, home: S.state.home, running: 0 }];
  return h('span', { class: 'proj-strip' },
    list.map(p => h('span', {
      class: `proj ${p.id === S.pid ? 'on' : ''}`, title: `${p.home}${p.branch ? `\n${p.branch}` : ''}${p.running ? `\n${p.running} agent(s) running` : ''}${p.id === S.pid ? '' : '\nClick to switch to its tab'}`,
      onclick: () => { if (p.id !== S.pid) app.openProjectTab(p.id); },
    },
    svgIcon('folder', 13), h('span', { class: 'ellipsis' }, p.name),
    p.running ? h('span', { class: 'proj-run', title: `${p.running} agent(s) running` }) : null,
    list.length > 1 ? h('button', { class: 'iconbtn proj-x', title: 'Close this project', onclick: guard((e) => { e.stopPropagation(); return app.closeProject(p); }) }, svgIcon('x', 12)) : null)),
    h('button', { class: 'iconbtn', title: 'Open another folder as a project (Ctrl/Cmd+O)', onclick: () => openFolderDialog().catch(errToast) }, svgIcon('plus', 14)));
}

app.refreshProjects = async () => {
  try {
    const p = await api('/api/projects');
    const changed = JSON.stringify(p) !== JSON.stringify(S.projects);
    S.projects = p;
    if (changed && S.state) renderTopbar();
  } catch { /* offline */ }
};

/** Bring the browser tab of project `id` to the front, opening it when it is not open yet. */
app.openProjectTab = (id) => {
  const name = `agentdesk-${id}`;
  const url = `/?p=${encodeURIComponent(id)}`;
  const w = window.open('', name);
  if (!w) { location.href = url; return; }  // pop-ups blocked: switch this tab instead
  try { if (w.location.href === 'about:blank') w.location.href = url; } catch { w.location.href = url; }
  w.focus();
};

app.closeProject = async (p) => {
  const running = p.running ? `\n\n${p.running} agent(s) running in it will be stopped.` : '';
  if (!await confirmDlg('Close project', `Close ${p.name}?\n${p.home}${running}\n\nIts sessions stay in its .agentdesk folder; open it again any time.`, { okLabel: 'Close project', danger: !!p.running })) return;
  S.projects = await api('/api/projects/close', { id: p.id });
  renderTopbar();
};

/** This tab's project was closed (here or in another tab): offer to reopen it or go to another one. */
app.projectClosed = async () => {
  if (document.getElementById('closed-overlay')) return;
  const box = h('div', { id: 'closed-overlay', class: 'closed-overlay' });
  document.body.append(box);
  const home = S.state?.home || S.closedHome || '';
  // the other open projects (this request needs no project of its own)
  const list = await fetch('/api/projects').then(r => r.json()).catch(() => null);
  const others = (list?.projects || []).filter(p => p.id !== S.pid);
  box.append(
    h('div', { class: 'closed-box' },
      h('h2', null, `${S.state?.homeName || (home ? home.split(/[\\/]/).pop() : 'This project')} was closed`),
      h('div', { class: 'muted mono' }, home),
      h('div', { class: 'row wrap', style: { marginTop: '14px', justifyContent: 'center' } },
        home ? h('button', { class: 'btn primary', onclick: guard(async () => {
          const r = await api('/api/projects/open', { path: home });
          location.href = `/?p=${encodeURIComponent(r.id)}`;
        }) }, 'Open it again') : null,
        others.map(p => h('button', { class: 'btn', onclick: () => { location.href = `/?p=${encodeURIComponent(p.id)}`; } }, `Go to ${p.name}`)))));
};

app.updateStatusbar = () => {
  const sb = clear(document.getElementById('statusbar'));
  const g = S.git;
  const running = app.terms ? app.terms.runningCount() : 0;
  sb.append(
    g?.isRepo ? h('span', { class: 'it', onclick: () => app.showView('git') }, svgIcon('branch', 13), `${g.branch}${g.state ? ` (${g.state})` : ''}`, g.upstream ? `  ↑${g.ahead} ↓${g.behind}` : '') : null,
    g?.isRepo ? h('span', { class: 'it', onclick: () => app.showView('git') }, svgIcon('diff', 13), `${(g.files || []).length} changed`) : null,
    S.session ? h('span', { class: 'it', onclick: () => app.showView('review') }, svgIcon('review', 13), `${S.session.title} · ${(S.session.comments || []).filter(c => c.status === 'open' || c.status === 'pending').length} open`) : null,
    S.projectTrust && !S.projectTrust.trusted ? h('span', { class: 'it trust-warn', title: 'The project\'s .agentdesk/settings.json is not approved and is ignored. Click to review it.', onclick: () => reviewProjectSettings(true) }, svgIcon('alert', 13), 'project settings ignored') : null,
    h('span', { class: 'it', onclick: () => app.toggleBottom() }, svgIcon('terminal', 13), `${running} running`),
    h('span', { class: 'grow' }),
    h('span', { class: 'it', title: S.state.root }, S.state.root),
    h('span', { class: 'it', onclick: () => quickOpen() }, 'Ctrl/⌘+P files · Ctrl+` terminal'));
};

// ------------------------------------------------------------------ refreshers

const refreshGitNow = async (force = false) => {
  const before = JSON.stringify(S.git);
  await refreshGitStatus();
  const changed = force || before !== JSON.stringify(S.git);
  if (S.state && S.git?.branch && S.git.branch !== S.state.branch) { S.state.branch = S.git.branch; renderTopbar(); }
  if (!changed) return;
  reviewProjectSettings();
  for (const t of allTabs()) if (t.obj instanceof FileEditor) t.obj.updateConflict();
  if (currentView === 'git' && !document.getElementById('sidebar').classList.contains('hidden')) views.git.render();
  if (currentView === 'explorer') views.explorer.render().catch(() => {});
  updateActivity();
  app.updateStatusbar();
};
app.refreshGit = debounce(() => refreshGitNow().catch(() => {}), 150);

app.onSessionChanged = () => {
  renderTopbar();
  updateActivity();
  app.updateStatusbar();
  if (currentView === 'review') views.review.render().catch(() => {});
  else if (allTabs().some(t => t.obj instanceof CompareView)) views.review.refreshChanges().then(() => app.syncCompareTabs()).catch(() => {});
  if (currentView === 'history') views.history.render().catch(() => {});
  for (const t of allTabs()) if (t.obj && t.obj.onSession) t.obj.onSession();
  app.updateCommentBadges();
  if (currentView === 'git' && !document.getElementById('sidebar').classList.contains('hidden')) views.git.render();
};

/** Open-comment badges on file tabs and in the explorer (after session changes / new tabs). */
app.updateCommentBadges = () => {
  const counts = openCommentCounts();
  for (const t of allTabs()) {
    if (!(t.obj instanceof FileEditor)) continue;
    let slot = t.tabEl.querySelector(':scope > .cb');
    if (!slot) { slot = h('span', { class: 'cb' }); t.tabEl.insertBefore(slot, t.tabEl.querySelector(':scope > .x')); }
    const b = commentBadge(counts.get(t.obj.path));
    slot.replaceChildren(...(b ? [b] : []));
  }
  if (views && views.explorer) views.explorer.updateCommentBadges();
};

app.reloadState = async () => {
  S.state = await api('/api/state');
  renderTopbar();
  app.updateStatusbar();
};

app.switchWorktree = async (path) => {
  const dirty = allTabs().filter(t => t.obj instanceof FileEditor && t.obj.dirty);
  if (dirty.length && !await confirmDlg('Unsaved changes', `${dirty.length} file(s) have unsaved changes that will be lost when switching worktrees. Continue?`, { danger: true, okLabel: 'Switch anyway' })) return;
  S.state = await api('/api/worktree/switch', { path });
  invalidateFiles();
  views.explorer.resetForRoot();
  renderTopbar();
  await refreshGitNow(true);
  await app.reloadOpenFiles();
  if (currentView === 'review') views.review.render().catch(() => {});
  toast(`Switched to worktree ${S.state.branch} (${S.state.root})`, 'ok');
};

app.hasUnsaved = () => allTabs().some(t => t.obj instanceof FileEditor && t.obj.dirty) || !!views.steering?.dirty;
app.openFolder = () => openFolderDialog().catch(errToast);

/** Theme = data-theme on <html> (CSS variable sets in style.css); cached so the next load starts in it. */
app.applyTheme = (name) => {
  const t = ['dark', 'blue', 'purple', 'light', 'wireframe', 'terminal'].includes(name) ? name : 'dark';
  if (t === 'dark') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = t;
  lsSet('theme', t);
};
app.applyTheme(lsGet('theme', 'dark'));

/** The changed-files List / Folders switch is shared: redraw the Review panel and every compare view. */
app.onFileListMode = () => {
  if (currentView === 'review') views.review.render(false).catch(() => {});
  for (const t of allTabs()) if (t.obj instanceof CompareView) t.obj.renderList();
};

app.applyUiSettings = () => {
  app.applyTheme(S.settings?.merged?.theme);
  for (const t of allTabs()) if (t.obj instanceof FileEditor) t.obj.applySettings();
  if (S.state) welcome();
  if (views.review && currentView === 'review') views.review.render(false).catch(() => {});  // e.g. merge requests switched on
  const fs = Number(S.settings?.merged?.editorFontSize) || 13;
  document.documentElement.style.setProperty('--ed-font', `${fs}px`);
  document.documentElement.style.setProperty('--ed-lh', `${Math.round(fs * 1.45)}px`);
};

// ------------------------------------------------------------------ events

function connectEvents() {
  const es = new EventSource(`/api/events?p=${encodeURIComponent(S.pid)}`);
  const onFs = debounce(() => { invalidateFiles(); if (currentView === 'explorer') views.explorer.render().catch(() => {}); }, 300);
  const onSession = debounce(async (ids) => {
    await loadActiveSession();
    app.onSessionChanged();
    for (const id of ids) for (const t of tabsById(`session:${id}`)) t.obj.refresh().catch(() => {});
  }, 120);
  const sessionIds = new Set();
  es.onmessage = (m) => {
    let ev;
    try { ev = JSON.parse(m.data); } catch { return; }
    switch (ev.type) {
      case 'term-out': app.terms.output(ev); break;
      case 'term-exit': app.terms.exited(ev); app.refreshGit(); break;
      case 'term-new': app.terms.add(ev.term, false); break;
      case 'term-closed': app.terms.removeLocal(ev.id); break;
      case 'session': sessionIds.add(ev.id); onSession([...sessionIds]); setTimeout(() => sessionIds.clear(), 200); break;
      case 'git': app.refreshGit(); break;
      case 'fs': onFs(); app.refreshGit(); break;
      case 'settings':
        api('/api/settings').then(s => { S.settings = s; app.applyUiSettings(); }).catch(() => {});
        reviewProjectSettings();
        if (currentView === 'steering' && !views.steering.dirty) views.steering.render().catch(() => {});
        break;
      case 'root': app.reloadState().then(() => app.refreshGit()); break;
      case 'project-closed': es.close(); app.projectClosed(); break;
    }
  };
  es.onerror = () => {
    document.getElementById('statusbar').classList.add('offline');
  };
  es.onopen = () => {
    document.getElementById('statusbar').classList.remove('offline');
    // re-sync terminals that may have produced output while disconnected
    for (const [id, it] of app.terms.items) {
      api(`/api/term/buffer?id=${encodeURIComponent(id)}`).then(b => { if (b.end > it.end) { it.end = 0; } }).catch(() => {});
    }
  };
}

// ------------------------------------------------------------------ layout helpers

app.toggleBottom = (show) => {
  const b = document.getElementById('bottom');
  const sash = document.getElementById('sash-bottom');
  const vis = show === undefined ? b.classList.contains('hidden') : show;
  b.classList.toggle('hidden', !vis);
  sash.style.display = vis ? '' : 'none';
  lsSet('bottomVisible', vis);
  if (vis) setTimeout(() => app.terms.refit(), 30);
};

function sashes() {
  const side = document.getElementById('sidebar');
  const bottom = document.getElementById('bottom');
  side.style.width = lsGet('sideW', 300) + 'px';
  bottom.style.height = lsGet('bottomH', 300) + 'px';
  const drag = (sash, onMove, onEnd) => sash.addEventListener('mousedown', (e) => {
    e.preventDefault();
    sash.classList.add('drag');
    const mm = (ev) => onMove(ev);
    const mu = () => { sash.classList.remove('drag'); document.removeEventListener('mousemove', mm); document.removeEventListener('mouseup', mu); onEnd(); };
    document.addEventListener('mousemove', mm);
    document.addEventListener('mouseup', mu);
  });
  drag(document.getElementById('sash-side'), (e) => {
    const w = Math.max(180, Math.min(innerWidth - 300, e.clientX - side.getBoundingClientRect().left));
    side.style.width = w + 'px';
  }, () => { lsSet('sideW', parseInt(side.style.width, 10)); app.terms.refit(); });
  drag(document.getElementById('sash-bottom'), (e) => {
    const r = document.getElementById('center').getBoundingClientRect();
    const hgt = Math.max(60, Math.min(r.height - 80, r.bottom - e.clientY));
    bottom.style.height = hgt + 'px';
    app.terms.refit();
  }, () => { lsSet('bottomH', parseInt(bottom.style.height, 10)); app.terms.refit(); });
}

function welcome() {
  const w = clear(welcomeEl);
  const mac = navigator.platform.toLowerCase().includes('mac');
  const m = mac ? '⌘' : 'Ctrl';
  w.append(h('h2', null, `agentdesk · ${S.state.homeName}`),
    h('div', null, 'Prompt agents, review their work, keep the history.'),
    h('div', { class: 'row', style: { marginTop: '8px' } },
      h('button', { class: 'btn primary', onclick: guard(() => runAction('review')) }, svgIcon('play', 14), 'Start a review'),
      h('button', { class: 'btn', onclick: guard(() => runAction('implement')) }, svgIcon('zap', 14), 'Implement something'),
      h('button', { class: 'btn', onclick: () => app.openSettings() }, svgIcon('settings', 14), 'Configure agent'),
      h('button', { class: 'btn', onclick: () => openFolderDialog().catch(errToast) }, svgIcon('folder', 14), 'Open folder…')),
    h('table', { style: { marginTop: '16px' } },
      [...['quickOpen', 'searchText', 'openFolder', 'toggleTerminal', 'newAgentTerminal', 'save', 'commentLine']
        .map(a => [pretty(S.settings?.merged?.shortcuts?.[a]), ACTIONS[a]]).filter(([k]) => k),
      ['click line number', 'Add review comment (files & diffs)'], ['Esc in editor', 'Vim normal mode (dd, y$, p, V + ↑/↓)']]
        .map(([k, v]) => h('tr', null, h('td', null, h('span', { class: 'kbd' }, k)), h('td', { style: { textAlign: 'left' } }, v)))));
}

const activeEditor = () => { const t = activeRec(); return t && t.obj instanceof FileEditor ? t.obj : null; };
const SHORTCUT_HANDLERS = {
  quickOpen: () => quickOpen(),
  searchText: () => app.showView('search'),
  openFolder: () => openFolderDialog(),
  toggleTerminal: () => { app.toggleBottom(); if (!app.terms.items.size && !document.getElementById('bottom').classList.contains('hidden')) return app.terms.newShell(); },
  newTerminal: () => app.terms.newShell(),
  newAgentTerminal: () => app.terms.newAgent(),
  save: () => activeEditor()?.save(),
  gotoLine: () => activeEditor()?.gotoPrompt(),
  commentLine: () => activeEditor()?.commentSelection(),
  prevChange: () => activeRec()?.obj?.gotoChange?.(-1),
  nextChange: () => activeRec()?.obj?.gotoChange?.(1),
  closeTab: () => activeRec() && closeTabRec(activeRec()),
  splitRight: () => splitActive('row'),
  splitDown: () => splitActive('column'),
  closeGroup: () => focused && closeGroup(focused),
  moveTabToNextGroup: () => moveToNextGroup(),
  focusGroup1: () => groups[0] && (groups[0].active ? activateTab(groups[0].active) : focusGroup(groups[0])),
  focusGroup2: () => groups[1] && (groups[1].active ? activateTab(groups[1].active) : focusGroup(groups[1])),
  focusGroup3: () => groups[2] && (groups[2].active ? activateTab(groups[2].active) : focusGroup(groups[2])),
  focusGroup4: () => groups[3] && (groups[3].active ? activateTab(groups[3].active) : focusGroup(groups[3])),
  toggleSidebar: () => app.showView(currentView, true),
  settings: () => app.openSettings(),
  review: () => runAction('review'),
  fix: () => runAction('fix'),
  implement: () => runAction('implement'),
};

function shortcuts() {
  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.repeat) return;
    if (document.querySelector('#modal-root .backdrop')) return; // dialogs handle their own keys
    if (e.target && e.target.closest && e.target.closest('.shortcut-input')) return; // recording a shortcut
    const action = actionFor(e, S.settings?.merged?.shortcuts);
    if (!action || !SHORTCUT_HANDLERS[action]) return;
    e.preventDefault();
    guard(SHORTCUT_HANDLERS[action])();
  });
  window.addEventListener('beforeunload', (e) => {
    if (app.hasUnsaved()) { e.preventDefault(); e.returnValue = ''; }
  });
  window.addEventListener('focus', () => {
    app.refreshGit();
    for (const g of groups) if (g.active && g.active.obj instanceof FileEditor) g.active.obj.checkDisk();
  });
}

// ------------------------------------------------------------------ boot

async function main() {
  try {
    [S.state, S.settings, S.projects] = await Promise.all([api('/api/state'), api('/api/settings'), api('/api/projects').catch(() => null)]);
  } catch (e) {
    if (e.message === 'project-closed') { app.projectClosed(); return; }
    document.body.textContent = `agentdesk: ${e.message}. Re-open the URL printed in the console.`;
    return;
  }
  // a tab without ?p= shows the default project: make its address name it, so reloads and links keep it
  if (!S.pid || S.pid !== S.state.id) { S.pid = S.state.id; history.replaceState(null, '', `/?p=${encodeURIComponent(S.pid)}`); }
  window.name = `agentdesk-${S.pid}`;  // lets the project strip in other tabs bring this tab forward
  document.title = `${S.state.homeName} — agentdesk`;
  S.activeId = S.state.activeSession || '';
  app.applyUiSettings();
  await Promise.all([loadActiveSession(), refreshGitStatus()]);
  focused = addGroup();
  layoutGroups();
  app.terms = new TermPanel();
  views = { explorer: new Explorer(), search: new SearchView(), git: new GitPanel(), review: new ReviewPanel(), history: new HistoryPanel(), steering: new SteeringPanel() };
  buildActivity();
  renderTopbar();
  sashes();
  welcome();
  shortcuts();
  app.toggleBottom(lsGet('bottomVisible', true));
  const sideWasHidden = lsGet('sideHidden', false);
  app.showView(views[currentView] ? currentView : 'explorer');
  if (sideWasHidden) app.showView(currentView, true);
  // every side panel header gets a "fold sidebar" button (same as Mod+B / clicking the active rail icon)
  const addFold = () => document.querySelectorAll('#sidebar .side-head').forEach(hd => {
    if (hd.querySelector(':scope > .fold-btn')) return;
    hd.append(h('button', { class: 'iconbtn fold-btn', title: `Fold sidebar (${pretty(S.settings?.merged?.shortcuts?.toggleSidebar || 'Mod+B')}; click the rail icon to bring it back)`, onclick: () => app.showView(currentView, true) }, svgIcon('sidebarFold', 16)));
  });
  new MutationObserver(addFold).observe(document.getElementById('sidebar'), { childList: true, subtree: true });
  addFold();
  app.updateStatusbar();
  connectEvents();
  // project settings can run commands: ask before using them (again when they change, e.g. after a pull)
  reviewProjectSettings();
  addEventListener('focus', () => reviewProjectSettings());
  await app.terms.load();
  await restoreLayout();
  // the other projects (opened or closed from other tabs, agents running) for the project strip
  addEventListener('focus', () => app.refreshProjects());
  setInterval(() => { if (document.visibilityState === 'visible') app.refreshProjects(); }, 15000);
  // background polling: git status + open file changes made by agents
  setInterval(() => {
    if (document.visibilityState !== 'visible') return;
    app.refreshGit();
    for (const g of groups) if (g.active && g.active.obj instanceof FileEditor) g.active.obj.checkDisk();
  }, 4000);
}

main();
