// Git: source-control sidebar, branches & graph tab, merge / rebase / compare dialogs, worktrees.

import { icon } from './icons.js';
import { h, api, S, app, toast, guard, clear, modal, confirmDlg, promptDlg, section, ctxMenu, qs, basename, dirname, lsGet, lsSet } from './util.js';
import { runHooks, openCommentCounts, commentBadge } from './review.js';
import { DiffView } from './diff.js';

const STC = { M: 'M', A: 'A', D: 'D', R: 'R', C: 'C', U: 'U', '?': 'U' };

export async function refreshGitStatus() {
  try { S.git = await api('/api/git/status'); } catch { S.git = { isRepo: false }; }
  return S.git;
}

/** Commit flow including agentdesk pre-/post-commit hooks. */
export async function doCommit({ message, amend, push, skipHooks }) {
  if (!skipHooks) await runHooks('pre-commit', { COMMIT_MESSAGE: message, AMEND: amend ? '1' : '' }, S.activeId);
  const staged = (S.git?.files || []).some(f => f.index !== ' ' && f.index !== '?');
  const r = await api('/api/git/commit', { message, amend, all: !staged && !amend, noVerify: false });
  toast((r.stdout || 'Committed').trim().split('\n')[0], 'ok');
  if (!skipHooks) runHooks('post-commit', { COMMIT_MESSAGE: message }, S.activeId).catch(() => {});
  if (push) await remoteOp('push', { skipHooks });
}

export async function remoteOp(op, { skipHooks = false } = {}) {
  if (op === 'force' || op === 'force-with-lease') {
    const msg = op === 'force'
      ? 'Force push will overwrite the remote branch, discarding any commits there that you do not have. Continue?'
      : 'Force push with lease overwrites the remote branch only if nobody else pushed since your last fetch. Continue?';
    if (!await confirmDlg('Force push', msg, { okLabel: 'Force push', danger: true })) return;
  }
  const isPush = op === 'push' || op.startsWith('force');
  if (isPush && !skipHooks) await runHooks('pre-push', { PUSH_MODE: op, BRANCH: S.state.branch }, S.activeId);
  const { cols, rows } = app.terms.size();
  const info = await api('/api/git/remote', { op, cols, rows });
  await app.terms.add(info, true);
  const code = await app.terms.waitExit(info.id);
  app.refreshGit();
  if (code === 0) {
    toast(`git ${op} finished`, 'ok', 2500);
    if (isPush && !skipHooks) runHooks('post-push', { PUSH_MODE: op }, S.activeId).catch(() => {});
  } else toast(`git ${op} failed (exit ${code}) — see terminal`, 'error');
}

// ------------------------------------------------------------------ sidebar

export class GitPanel {
  constructor() {
    this.el = h('div', { class: 'col', style: { height: '100%', gap: '0' } });
    this.msg = h('textarea', { placeholder: 'Commit message (Ctrl/Cmd+Enter to commit)', rows: 3, onkeydown: (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); this.commit(false); } } });
    this.amend = h('input', { type: 'checkbox' });
    this.skipHooks = h('input', { type: 'checkbox' });
  }

  async commit(push) {
    const message = this.msg.value.trim();
    if (!message && !this.amend.checked) { toast('Enter a commit message', 'warn'); this.msg.focus(); return; }
    await doCommit({ message, amend: this.amend.checked, push, skipHooks: this.skipHooks.checked });
    this.msg.value = '';
    this.amend.checked = false;
    app.refreshGit();
  }

  menu(e) {
    const r = e.target.getBoundingClientRect();
    ctxMenu(r.left, r.bottom + 2, [
      { label: 'Fetch (all, prune)', action: () => remoteOp('fetch') },
      { label: 'Pull', action: () => remoteOp('pull') },
      { label: 'Pull (rebase)', action: () => remoteOp('pull-rebase') },
      { label: 'Push', action: () => remoteOp('push') },
      { label: 'Force push (with lease)', action: () => remoteOp('force-with-lease'), danger: true },
      { label: 'Force push', action: () => remoteOp('force'), danger: true },
      '-',
      { label: 'Branches & graph', action: () => app.openBranches() },
      { label: 'New branch…', action: () => newBranchDialog() },
      { label: 'Merge into current…', action: () => mergeDialog() },
      { label: 'Rebase current…', action: () => rebaseDialog() },
      { label: 'Interactive rebase / squash…', action: () => rebaseDialog({ interactive: true }) },
      { label: 'Compare branches…', action: () => compareDialog() },
      '-',
      { label: 'Worktrees…', action: () => worktreeDialog() },
    ]);
  }

  render() {
    const g = S.git;
    clear(this.el);
    this.el.append(h('div', { class: 'side-head' }, h('span', { class: 'grow' }, 'Source control'),
      h('button', { class: 'iconbtn', title: 'Branches & graph', onclick: () => app.openBranches() }, icon('branch')),
      h('button', { class: 'iconbtn', title: 'Refresh', onclick: guard(() => app.refreshGit()) }, icon('refresh')),
      h('button', { class: 'iconbtn', title: 'More actions', onclick: (e) => this.menu(e) }, icon('more'))));
    const body = h('div', { class: 'side-body' });
    this.el.append(body);
    if (!g || !g.isRepo) { body.append(h('div', { class: 'pad muted' }, 'Not a git repository.')); return; }

    body.append(h('div', { class: 'pad row wrap', style: { paddingBottom: '2px' } },
      h('span', { style: { fontWeight: 600 } }, `⎇ ${g.branch || '(no branch)'}`),
      g.upstream ? h('span', { class: 'muted', style: { fontSize: '12px' } }, `↑${g.ahead} ↓${g.behind} ${g.upstream}`) : h('span', { class: 'muted', style: { fontSize: '12px' } }, 'no upstream'),
      h('span', { class: 'grow' }),
      h('button', { class: 'btn small', title: 'Pull', onclick: guard(() => remoteOp('pull')) }, icon('arrowDown')),
      h('button', { class: 'btn small', title: 'Push', onclick: guard(() => remoteOp('push')) }, icon('arrowUp'))));

    if (g.state) {
      const names = { rebasing: 'Rebase', merging: 'Merge', 'cherry-picking': 'Cherry-pick', reverting: 'Revert' };
      body.append(h('div', { class: 'statebanner' },
        h('b', null, `${names[g.state]} in progress`),
        g.conflicted.length ? h('div', null, `${g.conflicted.length} conflicted file(s): resolve them, then stage (✓) and continue.`) : h('div', null, 'No conflicts left — continue to finish.'),
        h('div', { class: 'row wrap' },
          h('button', { class: 'btn small primary', onclick: guard(() => gitOp(g.state, 'continue')) }, 'Continue'),
          g.state === 'rebasing' ? h('button', { class: 'btn small', onclick: guard(() => gitOp(g.state, 'skip')) }, 'Skip commit') : null,
          h('button', { class: 'btn small danger', onclick: guard(async () => { if (await confirmDlg('Abort', `Abort the ${g.state.replace('ing', '')}?`, { danger: true, okLabel: 'Abort' })) await gitOp(g.state, 'abort'); }) }, 'Abort'))));
    }

    body.append(h('div', { class: 'commitbox' }, this.msg,
      h('div', { class: 'row wrap' },
        h('button', { class: 'btn primary', onclick: guard(() => this.commit(false)) }, 'Commit'),
        h('button', { class: 'btn', onclick: guard(() => this.commit(true)) }, 'Commit & Push'),
        h('span', { class: 'grow' }),
        h('label', { class: 'chk', title: 'Amend the last commit' }, this.amend, 'amend'),
        h('label', { class: 'chk', title: 'Skip agentdesk hooks (pre-commit / pre-push)' }, this.skipHooks, 'no hooks'))));

    const files = g.files || [];
    const conflicts = files.filter(f => f.conflict);
    const staged = files.filter(f => !f.conflict && f.index !== ' ' && f.index !== '?');
    const changed = files.filter(f => !f.conflict && f.work !== ' ');

    if (conflicts.length) {
      body.append(section(`Merge conflicts (${conflicts.length})`, conflicts.map(f => this.fileRow(f, 'conflict')), { key: 'git-conflicts' }));
    }
    body.append(section(`Staged (${staged.length})`, staged.length ? staged.map(f => this.fileRow(f, 'staged')) : h('div', { class: 'pad muted' }, 'Nothing staged — Commit will commit all tracked changes.'), {
      key: 'git-staged',
      actions: [h('button', { class: 'iconbtn', title: 'Unstage all', onclick: guard(() => this.op('/api/git/unstage', [])) }, icon('minus'))],
    }));
    body.append(section(`Changes (${changed.length})`, changed.length ? changed.map(f => this.fileRow(f, 'changed')) : h('div', { class: 'pad muted' }, 'Working tree clean.'), {
      key: 'git-changes',
      actions: [
        h('button', { class: 'iconbtn', title: 'Open all changes as one diff', onclick: () => app.openDiff({ mode: 'head', path: '' }) }, icon('layers')),
        h('button', { class: 'iconbtn', title: 'Discard all changes', onclick: guard(() => this.discard(changed)) }, icon('undo')),
        h('button', { class: 'iconbtn', title: 'Stage all', onclick: guard(() => this.op('/api/git/stage', [])) }, icon('plus')),
      ],
    }));
  }

  async op(url, paths) { await api(url, { paths }); app.refreshGit(); }

  async discard(list) {
    if (!list.length) return;
    if (!await confirmDlg('Discard changes', `Discard changes in ${list.length} file(s)? Untracked files will be deleted. This cannot be undone.`, { okLabel: 'Discard', danger: true })) return;
    await api('/api/git/discard', { paths: list.filter(f => f.work !== '?').map(f => f.path), untracked: list.filter(f => f.work === '?').map(f => f.path) });
    app.refreshGit();
  }

  fileRow(f, kind) {
    const letter = kind === 'staged' ? f.index : kind === 'conflict' ? 'C' : (f.work === '?' ? 'U' : f.work);
    const open = () => {
      if (kind === 'conflict') return app.openFile(f.path);
      if (kind === 'staged') return app.openDiff({ mode: 'staged', path: f.path });
      return app.openDiff({ mode: 'working', path: f.path, untracked: f.work === '?' });
    };
    const acts = [h('button', { class: 'iconbtn', title: 'Open file', onclick: (e) => { e.stopPropagation(); app.openFile(f.path); } }, icon('external'))];
    if (kind === 'staged') acts.push(h('button', { class: 'iconbtn', title: 'Unstage', onclick: guard(async (e) => { e.stopPropagation(); await this.op('/api/git/unstage', [f.path]); }) }, icon('minus')));
    if (kind === 'changed') {
      acts.push(h('button', { class: 'iconbtn', title: 'Discard', onclick: guard(async (e) => { e.stopPropagation(); await this.discard([f]); }) }, icon('undo')));
      acts.push(h('button', { class: 'iconbtn', title: 'Stage', onclick: guard(async (e) => { e.stopPropagation(); await this.op('/api/git/stage', [f.path]); }) }, icon('plus')));
    }
    if (kind === 'conflict') acts.push(h('button', { class: 'iconbtn', title: 'Mark resolved (stage)', onclick: guard(async (e) => { e.stopPropagation(); await this.op('/api/git/stage', [f.path]); }) }, icon('check')));
    return h('div', { class: 'list-row', title: f.orig ? `${f.orig} → ${f.path}` : f.path, onclick: open,
      oncontextmenu: (e) => { e.preventDefault(); ctxMenu(e.clientX, e.clientY, [
        { label: 'Open diff', action: open }, { label: 'Open file', action: () => app.openFile(f.path) },
        { label: 'Copy path', action: () => navigator.clipboard.writeText(f.path) }]); } },
    h('span', { class: `stc st-${STC[letter] || letter}` }, STC[letter] || letter),
    h('span', { class: 'ellipsis' }, basename(f.path)),
    h('span', { class: 'muted ellipsis grow', style: { fontSize: '11px' } }, dirname(f.path)),
    commentBadge(openCommentCounts().get(f.path)),
    h('span', { class: 'acts' }, acts));
  }
}

async function gitOp(kind, op) {
  try {
    const r = await api('/api/git/op', { kind, op });
    toast((r.stdout || r.stderr || `${op} done`).trim().slice(0, 400), 'ok');
  } finally { app.refreshGit(); }
}

// ------------------------------------------------------------------ dialogs

async function refNames() {
  const b = await api('/api/git/branches');
  return { b, names: [...b.local.map(x => x.name), ...b.remote.map(x => x.name), ...b.tags] };
}

function refInput(names, value = '', placeholder = '') {
  const id = 'dl-' + Math.random().toString(36).slice(2);
  return [h('input', { type: 'text', list: id, value, placeholder }), h('datalist', { id }, names.map(n => h('option', { value: n })))];
}

export async function newBranchDialog(start = '') {
  const { names } = await refNames();
  const name = h('input', { type: 'text', placeholder: 'feature/my-change', autofocus: true });
  const [startIn, dl] = refInput(names, start, 'HEAD');
  const checkout = h('input', { type: 'checkbox', checked: true });
  modal({
    title: 'New branch',
    body: [h('label', { class: 'field' }, h('span', null, 'Name'), name), h('label', { class: 'field' }, h('span', null, 'Start point'), startIn, dl),
      h('label', { class: 'chk' }, checkout, 'Check out the new branch')],
    buttons: [{ label: 'Cancel' }, { label: 'Create', primary: true, onClick: async () => {
      await api('/api/git/branch-create', { name: name.value.trim(), start: startIn.value.trim(), checkout: checkout.checked });
      toast('Branch created', 'ok'); app.refreshGit();
    } }],
  });
}

export async function mergeDialog(ref = '') {
  const { names } = await refNames();
  const [refIn, dl] = refInput(names.filter(n => n !== S.state.branch), ref, 'branch to merge');
  const mode = h('select', null,
    h('option', { value: 'ff' }, 'Default (fast-forward if possible)'),
    h('option', { value: 'no-ff' }, 'Always create a merge commit (--no-ff)'),
    h('option', { value: 'ff-only' }, 'Fast-forward only (--ff-only)'),
    h('option', { value: 'squash' }, 'Squash into one change set (--squash), then commit'));
  const msg = h('input', { type: 'text', placeholder: 'Merge commit message (optional)' });
  modal({
    title: `Merge into ${S.state.branch}`,
    body: [h('label', { class: 'field' }, h('span', null, 'Branch / ref'), refIn, dl), h('label', { class: 'field' }, h('span', null, 'Mode'), mode),
      h('label', { class: 'field' }, h('span', null, 'Message'), msg)],
    buttons: [{ label: 'Cancel' }, { label: 'Merge', primary: true, onClick: async () => {
      const r = refIn.value.trim();
      if (!r) return false;
      await runHooks('pre-merge', { MERGE_REF: r, MERGE_MODE: mode.value }, S.activeId);
      try {
        const res = await api('/api/git/merge', { ref: r, mode: mode.value, message: msg.value });
        if (mode.value === 'squash') {
          app.showView('git');
          setTimeout(() => { const ta = document.querySelector('.commitbox textarea'); if (ta) ta.value = (res.squashMessage || `Squashed ${r}`).replace(/^#.*$/mg, '').trim(); }, 300);
          toast('Squashed changes are staged — review and commit to finish.', 'ok', 7000);
        } else toast((res.stdout || 'Merged').trim().slice(0, 300), 'ok');
      } catch (e) {
        toast(`Merge stopped: ${e.message}`, 'error', 12000);
      } finally { app.refreshGit(); }
    } }],
  });
}

export async function rebaseDialog({ onto = '', interactive = false } = {}) {
  const { names } = await refNames();
  const [ontoIn, dl] = refInput(names, onto || (await api('/api/git/defaultbase')).base, 'upstream branch / commit');
  const autostash = h('input', { type: 'checkbox', checked: true });
  const list = h('div', { class: 'rebase-list' });
  let todo = [];
  const load = guard(async () => {
    const c = await api(`/api/git/commits?${qs({ range: `${ontoIn.value.trim()}..HEAD` })}`);
    todo = c.commits.map(x => ({ ...x, action: 'pick', message: x.subject }));
    draw();
  });
  const draw = () => {
    clear(list);
    if (!todo.length) { list.append(h('div', { class: 'muted' }, 'No commits between the base and HEAD.')); return; }
    list.append(h('div', { class: 'hint' }, 'Oldest first. squash/fixup melds a commit into the one above it.'));
    todo.forEach((t, i) => {
      const sel = h('select', { onchange: (e) => { t.action = e.target.value; draw(); } },
        ['pick', 'reword', 'squash', 'fixup', 'drop'].map(a => h('option', { value: a, selected: a === t.action, disabled: i === 0 && (a === 'squash' || a === 'fixup') }, a)));
      list.append(h('div', { class: `rb ${t.action}` }, sel, h('span', { class: 'mono h', style: { color: 'var(--yellow)' } }, t.short),
        t.action === 'reword' ? h('input', { type: 'text', class: 'grow', value: t.message, oninput: (e) => { t.message = e.target.value; } }) : h('span', { class: 's', title: t.subject }, t.subject),
        h('button', { class: 'iconbtn', disabled: i === 0, onclick: () => { [todo[i - 1], todo[i]] = [todo[i], todo[i - 1]]; draw(); } }, icon('arrowUp')),
        h('button', { class: 'iconbtn', disabled: i === todo.length - 1, onclick: () => { [todo[i + 1], todo[i]] = [todo[i], todo[i + 1]]; draw(); } }, icon('arrowDown'))));
    });
    list.append(h('div', { class: 'row', style: { marginTop: '6px' } },
      h('button', { class: 'btn small', onclick: () => { todo.forEach((t, i) => { if (i > 0) t.action = 'squash'; }); draw(); } }, 'Squash all into first'),
      h('button', { class: 'btn small', onclick: () => { todo.forEach(t => { t.action = 'pick'; }); draw(); } }, 'Reset')));
  };
  if (interactive) load();
  modal({
    title: interactive ? `Interactive rebase of ${S.state.branch}` : `Rebase ${S.state.branch}`,
    wide: interactive,
    body: [h('label', { class: 'field' }, h('span', null, 'Onto'), h('div', { class: 'row' }, ontoIn, dl, interactive ? h('button', { class: 'btn small', onclick: load }, 'Load commits') : null)),
      h('label', { class: 'chk' }, autostash, 'Autostash uncommitted changes'),
      interactive ? list : h('div', { class: 'hint' }, 'Replays your commits on top of the selected ref. Use force push afterwards if the branch was already pushed.')],
    buttons: [{ label: 'Cancel' }, { label: 'Start rebase', primary: true, onClick: async () => {
      const ontoV = ontoIn.value.trim();
      if (!ontoV) return false;
      if (interactive && todo.length && todo[0].action !== 'pick' && todo[0].action !== 'reword' && todo[0].action !== 'drop') { toast('The first commit must be pick/reword/drop', 'warn'); return false; }
      await runHooks('pre-rebase', { ONTO: ontoV }, S.activeId);
      try {
        const r = await api('/api/git/rebase', { onto: ontoV, autostash: autostash.checked, todo: interactive ? todo.map(t => ({ hash: t.hash, action: t.action, message: t.message })) : [] });
        toast((r.stderr || r.stdout || 'Rebased').trim().split('\n').pop(), 'ok');
      } catch (e) {
        toast(`Rebase stopped: ${e.message}`, 'error', 12000);
      } finally { app.refreshGit(); }
    } }],
  });
}

/** Choose what to compare. `forSession`: primary action sets the active session's comparison. */
export async function compareDialog(a = '', b = undefined, { dots = 3, forSession = false } = {}) {
  const { names } = await refNames();
  const [aIn, dla] = refInput(names, a || (await api('/api/git/defaultbase')).base, 'branch, tag or commit');
  const [bIn, dlb] = refInput(names, b === undefined ? S.state.branch : b, 'empty = working tree (incl. uncommitted)');
  const three = h('input', { type: 'checkbox', checked: dots !== 2 });
  const spec = () => ({ from: aIn.value.trim(), to: bIn.value.trim(), dots: three.checked ? 3 : 2 });
  modal({
    title: forSession ? 'What should this session review?' : 'Compare',
    body: [h('label', { class: 'field' }, h('span', null, 'Compare (B) — the version being reviewed'), bIn, dlb),
      h('label', { class: 'field' }, h('span', null, 'Against (A) — the base'), aIn, dla),
      h('label', { class: 'chk' }, three, 'Only changes on B since it branched off A, like a merge request (diff against the merge base); unchecked = against A\'s current tip'),
      h('div', { class: 'hint' }, 'Leave B empty to compare A with your working tree (committed + uncommitted + untracked changes). Comments you add in the compare view refer to B\'s line numbers; Review sends the agent exactly this comparison.')],
    buttons: [{ label: 'Cancel' },
      { label: forSession ? 'Open compare view' : 'Review this comparison', onClick: async () => {
        if (!spec().from) { toast('Choose the base (A)', 'warn'); return false; }
        if (forSession) app.openCompare(spec()); else await app.reviewCompare(spec());
      } },
      { label: forSession ? 'Use for this session' : 'Compare', primary: true, onClick: async () => {
        if (!spec().from) { toast('Choose the base (A)', 'warn'); return false; }
        if (forSession) {
          await api('/api/session/update', { id: S.session.id, compare: spec() });
          toast('Review session comparison updated', 'ok');
        } else app.openCompare(spec());
      } }],
  });
}

export async function worktreeDialog() {
  const st = await api('/api/state');
  const list = h('div', { class: 'col' });
  for (const w of st.worktrees) {
    const cur = w.path === st.root;
    list.append(h('div', { class: 'card row' },
      h('div', { class: 'grow' }, h('div', null, h('b', null, w.branch || (w.detached ? `(detached ${w.head})` : '')), cur ? h('span', { class: 'badge green', style: { marginLeft: '6px' } }, 'current') : null),
        h('div', { class: 'mono muted', style: { fontSize: '12px' } }, w.path)),
      !cur ? h('button', { class: 'btn small', onclick: guard(async () => { await app.switchWorktree(w.path); m.close(); }) }, 'Switch') : null,
      !cur && w.path !== st.home ? h('button', { class: 'btn small danger', onclick: guard(async () => {
        if (!await confirmDlg('Remove worktree', `Remove worktree at\n${w.path}?\n(The branch is kept.)`, { danger: true, okLabel: 'Remove' })) return;
        try { await api('/api/worktree/remove', { path: w.path }); }
        catch (e) {
          if (!await confirmDlg('Worktree has changes', `${e.message}\n\nForce removal (discarding its uncommitted changes)?`, { danger: true, okLabel: 'Force remove' })) return;
          await api('/api/worktree/remove', { path: w.path, force: true });
        }
        m.close(); toast('Worktree removed', 'ok'); app.reloadState();
      }) }, 'Remove') : null));
  }
  const m = modal({ title: 'Worktrees', wide: true, body: [list], buttons: [{ label: 'Close' }, { label: 'New worktree', primary: true, onClick: () => { addWorktreeDialog(); } }] });
}

export async function addWorktreeDialog() {
  const { names } = await refNames();
  const branch = h('input', { type: 'text', placeholder: 'feature/x', autofocus: true });
  const isNew = h('input', { type: 'checkbox', checked: true });
  const [baseIn, dl] = refInput(names, S.state.branch);
  const path = h('input', { type: 'text', placeholder: `../${S.state.homeName}-<branch>` });
  branch.addEventListener('input', () => { path.placeholder = `${S.state.homeName}-${branch.value.replace(/[^\w.-]+/g, '-')}`; });
  modal({
    title: 'New worktree',
    body: [h('label', { class: 'field' }, h('span', null, 'Branch'), branch), h('label', { class: 'chk' }, isNew, 'Create a new branch'),
      h('label', { class: 'field' }, h('span', null, 'Base for the new branch'), baseIn, dl),
      h('label', { class: 'field' }, h('span', null, 'Folder (relative to the parent of the repository, or absolute)'), path),
      h('div', { class: 'hint' }, 'The new worktree opens in this window right away; switch between worktrees from the top bar.')],
    buttons: [{ label: 'Cancel' }, { label: 'Create & switch', primary: true, onClick: async () => {
      const b = branch.value.trim();
      if (!b) return false;
      const p = path.value.trim() || `${S.state.homeName}-${b.replace(/[^\w.-]+/g, '-')}`;
      const r = await api('/api/worktree/add', { path: p, branch: b, newBranch: isNew.checked, base: isNew.checked ? baseIn.value.trim() : '' });
      await app.switchWorktree(r.path);
      toast(`Worktree created at ${r.path}`, 'ok');
    } }],
  });
}

// ------------------------------------------------------------------ branches & graph tab

function refBadges(refs, remotes) {
  if (!refs) return [];
  return refs.split(', ').map(r => {
    if (r.startsWith('HEAD -> ')) return h('span', { class: 'ref head' }, r.slice(8));
    if (r === 'HEAD') return h('span', { class: 'ref head' }, 'HEAD');
    if (r.startsWith('tag: ')) return h('span', { class: 'ref tag' }, r.slice(5));
    if (remotes ? remotes.has(r) : /^(origin|upstream)\//.test(r)) return h('span', { class: 'ref remote' }, r);
    return h('span', { class: 'ref local' }, r);
  });
}

function graphSpan(g) {
  const out = h('span', { class: 'g' });
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === ' ') { out.append(' '); continue; }
    out.append(h('span', { class: `g${Math.floor(i / 2) % 7}` }, c === '*' ? '●' : c));
  }
  return out;
}

export class BranchesView {
  constructor() {
    this.all = lsGet('graphAll', true);
    this.el = h('div', { class: 'editor' });
    this.left = h('div', { class: 'left' });
    this.graph = h('div', { class: 'graph' });
    this.allCb = h('input', { type: 'checkbox', checked: this.all, onchange: (e) => { this.all = e.target.checked; lsSet('graphAll', this.all); this.refresh(); } });
    this.el.append(h('div', { class: 'toolbar' }, h('b', null, 'Branches & history'), h('span', { class: 'grow' }),
      h('label', { class: 'chk' }, this.allCb, 'all branches'),
      h('button', { class: 'btn small', onclick: guard(() => newBranchDialog()) }, 'New branch'),
      h('button', { class: 'btn small', onclick: guard(() => mergeDialog()) }, 'Merge…'),
      h('button', { class: 'btn small', onclick: guard(() => rebaseDialog({ interactive: true })) }, 'Rebase / squash…'),
      h('button', { class: 'btn small', onclick: guard(() => compareDialog()) }, 'Compare…'),
      h('button', { class: 'btn small', onclick: guard(() => remoteOp('fetch')) }, 'Fetch'),
      h('button', { class: 'btn small', onclick: guard(() => this.refresh()) }, icon('refresh'))),
    h('div', { class: 'split' }, this.left, h('div', { class: 'right' }, this.graph)));
  }

  async refresh() {
    const [b, g] = await Promise.all([api('/api/git/branches'), api(`/api/git/graph?${qs({ limit: 600, all: this.all ? 1 : 0 })}`)]);
    this.remotes = new Set(b.remote.map(x => x.name));
    this.renderBranches(b);
    this.renderGraph(g);
  }

  branchMenu(e, br, remote) {
    e.preventDefault();
    const cur = S.state.branch;
    const local = remote ? br.name.split('/').slice(1).join('/') : br.name;
    ctxMenu(e.clientX, e.clientY, [
      !br.current ? { label: `Checkout ${remote ? local : br.name}`, action: async () => { await api('/api/git/checkout', { ref: remote ? local : br.name }); app.refreshGit(); this.refresh(); app.reloadOpenFiles(); } } : null,
      !br.current ? { label: `Merge into ${cur}…`, action: () => mergeDialog(br.name) } : null,
      !br.current ? { label: `Rebase ${cur} onto this…`, action: () => rebaseDialog({ onto: br.name }) } : null,
      { label: 'Interactive rebase onto this…', action: () => rebaseDialog({ onto: br.name, interactive: true }) },
      !br.current ? { label: `Compare ${cur} against this`, action: () => app.openCompare({ from: br.name, to: cur, dots: 3 }) } : null,
      !br.current ? { label: `Compare this against ${cur}`, action: () => app.openCompare({ from: cur, to: br.name, dots: 3 }) } : null,
      { label: 'Compare with…', action: () => compareDialog(cur, br.name) },
      { label: 'Review this branch (compare)…', action: () => compareDialog(br.current ? '' : cur, br.name) },
      { label: 'New branch from here…', action: () => newBranchDialog(br.name) },
      { label: 'New worktree…', action: () => addWorktreeDialog() },
      '-',
      { label: 'Copy name', action: () => navigator.clipboard.writeText(br.name) },
      !br.current ? { label: remote ? 'Delete remote branch…' : 'Delete branch…', danger: true, action: async () => {
        if (!await confirmDlg('Delete branch', `Delete ${remote ? 'remote ' : ''}branch ${br.name}?`, { danger: true, okLabel: 'Delete' })) return;
        try { await api('/api/git/branch-delete', { name: br.name, remote }); }
        catch (err) {
          if (remote || !await confirmDlg('Branch not merged', `${err.message}\n\nForce delete?`, { danger: true, okLabel: 'Force delete' })) return;
          await api('/api/git/branch-delete', { name: br.name, force: true });
        }
        this.refresh();
      } } : null,
    ]);
  }

  renderBranches(b) {
    clear(this.left);
    const row = (br, remote) => h('div', { class: 'list-row', title: `${br.name}\n${br.subject}\n${br.date}`, onclick: (e) => this.branchMenu(e, br, remote), oncontextmenu: (e) => this.branchMenu(e, br, remote) },
      h('span', { style: { width: '10px', color: 'var(--green)' } }, br.current ? '●' : ''),
      h('span', { class: 'ellipsis grow', style: { fontWeight: br.current ? 600 : 400 } }, br.name),
      br.track ? h('span', { class: 'muted', style: { fontSize: '11px' } }, br.track) : null,
      h('span', { class: 'muted', style: { fontSize: '11px' } }, br.date));
    this.left.append(section(`Local (${b.local.length})`, b.local.map(x => row(x, false)), { key: 'br-local' }));
    this.left.append(section(`Remote (${b.remote.length})`, b.remote.map(x => row(x, true)), { key: 'br-remote' }));
    if (b.tags.length) this.left.append(section(`Tags (${b.tags.length})`, b.tags.map(t => h('div', { class: 'list-row' }, h('span', { class: 'ellipsis' }, t))), { key: 'br-tags', collapsed: true }));
  }

  renderGraph(g) {
    clear(this.graph);
    if (g.error) this.graph.append(h('div', { class: 'pad warn' }, g.error));
    for (const r of g.rows) {
      if (!r.hash) { this.graph.append(h('div', { class: 'grow-row' }, graphSpan(r.graph))); continue; }
      const el = h('div', { class: 'grow-row', title: `${r.hash}\n${r.author} · ${r.date}`,
        onclick: () => { this.graph.querySelectorAll('.sel').forEach(x => x.classList.remove('sel')); el.classList.add('sel'); app.openCommit(r.hash, r.subject); },
        oncontextmenu: (e) => { e.preventDefault(); ctxMenu(e.clientX, e.clientY, [
          { label: 'Show commit', action: () => app.openCommit(r.hash, r.subject) },
          { label: 'Compare with working tree', action: () => app.openCompare({ from: r.hash, to: '', dots: 3 }) },
          { label: 'Compare with parent', action: () => app.openCompare({ from: `${r.hash}~1`, to: r.hash, dots: 2 }) },
          { label: 'New branch here…', action: () => newBranchDialog(r.hash) },
          { label: 'Interactive rebase from here…', action: () => rebaseDialog({ onto: r.hash, interactive: true }) },
          { label: 'Checkout (detached)', action: async () => { if (await confirmDlg('Checkout', `Check out ${r.short} in detached HEAD state?`)) { await api('/api/git/checkout', { ref: r.hash }); app.refreshGit(); this.refresh(); } } },
          { label: 'Copy hash', action: () => navigator.clipboard.writeText(r.hash) },
        ]); } },
      graphSpan(r.graph), h('span', { class: 'h' }, r.short), refBadges(r.refs, this.remotes), h('span', { class: 's' }, r.subject), h('span', { class: 'a' }, `${r.author}, ${r.date}`));
      this.graph.append(el);
    }
  }
}

export class CommitView {
  constructor(hash) {
    this.hash = hash;
    this.el = h('div', { class: 'editor' });
  }
  async refresh() {
    const c = await api(`/api/git/commit?hash=${encodeURIComponent(this.hash)}`);
    clear(this.el);
    const dv = new DiffView({ title: `${c.hash.slice(0, 10)} — ${c.message.split('\n')[0]}`, load: async () => c.diff });
    this.el.append(h('div', { class: 'pad', style: { borderBottom: '1px solid var(--line)' } },
      h('div', { style: { whiteSpace: 'pre-wrap', fontWeight: 600 } }, c.message.trim()),
      h('div', { class: 'muted', style: { fontSize: '12px', marginTop: '4px' } }, `${c.author} · ${c.date}`, c.refs ? ' · ' : '', refBadges(c.refs)),
      h('div', { class: 'mono muted', style: { fontSize: '11px' } }, `${c.hash}  parents: ${c.parents}`)), dv.el);
    await dv.refresh();
  }
}
