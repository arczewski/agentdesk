// Review sessions: comments, agent runs (review / fix / implement / adapt), hooks, history.

import { icon } from './icons.js';
import { h, api, S, app, toast, guard, clear, modal, spinner, confirmDlg, promptDlg, section, ago, fmtDate, statusLabel, lsGet, lsSet, qs } from './util.js';

// ------------------------------------------------------------------ helpers

/** Comments on a file, for the version identified by `ref` ('' = working tree). */
export function commentsFor(path, ref = '') {
  return S.session ? (S.session.comments || []).filter(c => c.file === path && (c.ref || '') === ref) : [];
}

// ------------------------------------------------------------------ open-comment indicators

/** Comments still needing attention: open (user), needs triage (agent), accepted (to be fixed). */
export const isOpenComment = (c) => c.status === 'open' || c.status === 'pending' || c.status === 'accepted';

/** Open comments of the active session per file path. `ref`: only that version ('' = working tree); omitted = any. */
export function openCommentCounts(ref) {
  const m = new Map();
  for (const c of (S.session && S.session.comments) || []) {
    if (!c.file || !isOpenComment(c) || (ref !== undefined && (c.ref || '') !== ref)) continue;
    const e = m.get(c.file) || { n: 0, open: 0, pending: 0, accepted: 0 };
    e.n++; e[c.status]++;
    m.set(c.file, e);
  }
  return m;
}

/** Sum for a folder: every file below `dir`. */
export function openCommentsUnder(counts, dir) {
  const pre = dir ? dir + '/' : '';
  let n = 0;
  for (const [p, e] of counts) if (p.startsWith(pre)) n += e.n;
  return n;
}

/** Small speech-bubble badge with the count; null when there is nothing open. */
export function commentBadge(e, { folder = false } = {}) {
  const n = typeof e === 'number' ? e : e ? e.n : 0;
  if (!n) return null;
  const parts = typeof e === 'object' && e
    ? [e.open && `${e.open} open`, e.pending && `${e.pending} needs triage`, e.accepted && `${e.accepted} accepted (to fix)`].filter(Boolean).join(', ')
    : `${n} open`;
  return h('span', { class: `cbadge ${folder ? 'folder' : ''} ${typeof e === 'object' && e && e.pending ? 'triage' : ''}`, title: folder ? `${n} open comment${n === 1 ? '' : 's'} in this folder` : `Comments: ${parts}` },
    icon('review', 11), String(n));
}

export function compareLabel(c) {
  if (!c || !c.from) return '';
  return `${c.from}${c.dots === 2 ? '..' : '...'}${c.to || 'working tree'}`;
}

function loc(c) {
  let s = c.file || '(general)';
  if (c.line) s += `:${c.line}${c.endLine && c.endLine > c.line ? '-' + c.endLine : ''}`;
  if (c.side === 'old') s += ' (old)';
  else if (c.ref) s += ` @ ${c.ref}`;
  return s;
}

async function updateComment(c, patch) {
  await api('/api/comment/update', { sessionId: S.session.id, id: c.id, ...patch });
}

/** Toolbar control "[💬 n] [↑] [↓]" (or just the arrows): jump to the previous / next comment in a file view. Returns { el, setCount }. */
export function commentNav(onMove, { showCount = true } = {}) {
  const count = h('span', { class: 'cnav-n' }, '0');
  const el = h('span', { class: `cnav ${showCount ? '' : 'arrows'}`, title: 'Comments in this view' }, showCount ? icon('review', 13) : null, showCount ? count : null,
    h('button', { class: 'iconbtn', title: 'Previous comment', onclick: () => onMove(-1) }, icon('chevronUp', 14)),
    h('button', { class: 'iconbtn', title: 'Next comment', onclick: () => onMove(1) }, icon('chevronDown', 14)));
  const setCount = (n) => { count.textContent = String(n); el.classList.toggle('none', !n); };
  setCount(0);
  return { el, setCount };
}

// ------------------------------------------------------------------ merge requests

/** "!12" (GitLab) / "#12" (Forgejo). */
export function mrLabel(mr) { return mr ? `${mr.kind === 'glab' ? '!' : '#'}${mr.id}` : ''; }

/** Whether comment `c` was already posted to the merge request linked now. */
export function pushedHere(c) { return !!(S.session?.mr && c.pushed && c.pushed.key === S.session.mr.key); }

/** Accepted findings not on the linked merge request yet. */
export function unpushedAccepted(s = S.session) { return (s?.comments || []).filter(c => c.status === 'accepted' && !pushedHere(c)); }

/** The push running now ({all} or {ids}), or null. Every push button stays disabled while it runs. */
let pushBusy = null;
const pushingThis = (key) => !!pushBusy && (key === 'all' ? pushBusy.all : (pushBusy.all || pushBusy.ids.includes(key)));

/** A push button (`key`: 'all' or a comment id) that knows to stay disabled while a push runs. */
function pushButton(key, label, onclick, { disabled = false, title = '' } = {}) {
  const b = h('button', { class: 'btn small', title, onclick: guard(onclick), dataset: { push: key, idleDisabled: disabled ? '1' : '' } }, label);
  syncPushButton(b);
  return b;
}

function syncPushButton(b) {
  b.disabled = !!pushBusy || b.dataset.idleDisabled === '1';
  b.classList.toggle('busy', pushingThis(b.dataset.push));
  const sp = b.querySelector(':scope > .spin');
  if (pushingThis(b.dataset.push)) { if (!sp) b.prepend(spinner(12)); } else sp?.remove();
}

const syncPushButtons = () => document.querySelectorAll('button[data-push]').forEach(syncPushButton);

/** Post comments to the linked merge request: `ids`, or every accepted one not pushed yet. */
export async function pushToMr(ids = null) {
  if (pushBusy) return;
  const s = S.session;
  if (!s?.mr) { await linkMrDialog(); if (!S.session?.mr) return; }
  pushBusy = ids ? { all: false, ids } : { all: true, ids: [] };
  syncPushButtons();
  let r;
  try { r = await api('/api/forge/push', ids ? { sessionId: s.id, ids } : { sessionId: s.id }); }
  finally { pushBusy = null; syncPushButtons(); }
  const where = `${mrLabel(S.session.mr)}`;
  const parts = [r.inline ? `${r.inline} on their lines` : '', r.general ? `${r.general} as general comments (line not in the MR diff)` : ''].filter(Boolean).join(', ');
  if (r.pushed) toast(`Posted ${r.pushed} comment${r.pushed === 1 ? '' : 's'} to ${where}${parts ? `: ${parts}` : ''}`, 'ok', 6000);
  if ((r.failed || []).length) {
    const byId = new Map((S.session.comments || []).map(c => [c.id, c]));
    modal({
      title: `${r.failed.length} comment${r.failed.length === 1 ? '' : 's'} not posted`, wide: true,
      body: h('div', { class: 'col' }, r.failed.map(f => h('div', { class: 'item' },
        h('div', { class: 'mono', style: { fontSize: '12px' } }, byId.get(f.id) ? loc(byId.get(f.id)) : f.id),
        h('div', { class: 'warn', style: { whiteSpace: 'pre-wrap' } }, f.error)))),
      buttons: [{ label: 'Close', primary: true }],
    });
  }
  await loadActiveSession();
}

/** Pick an open merge request of this project (or type its number) and link it to the active session. */
export async function linkMrDialog() {
  const s = S.session;
  if (!s) return;
  const list = h('div', { class: 'mr-list' }, h('div', { class: 'row muted' }, spinner(14), 'Loading open merge requests…'));
  const idIn = h('input', { type: 'text', placeholder: 'number, e.g. 42', style: { width: '140px' }, value: s.mr ? String(s.mr.id) : '',
    onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); dlg.buttons[1].click(); } } });
  let dlg;
  const link = async (id) => {
    const n = String(id).trim().replace(/^[!#]/, '');
    if (!/^\d+$/.test(n)) throw new Error('Enter the merge request number');
    const r = await api('/api/forge/link', { sessionId: s.id, id: Number(n) });
    toast(`Linked ${mrLabel(r.mr)} ${r.mr.title}`, 'ok');
    await loadActiveSession();
  };
  dlg = modal({
    title: 'Link merge request', wide: true,
    body: h('div', { class: 'col' }, list,
      h('div', { class: 'row', style: { marginTop: '6px' } }, h('span', { class: 'muted' }, 'Or by number'), idIn)),
    footLeft: s.mr ? h('button', { class: 'btn danger', onclick: guard(async () => {
      await api('/api/forge/link', { sessionId: s.id, id: 0 }); toast('Merge request unlinked', 'ok'); dlg.close(); await loadActiveSession();
    }) }, 'Unlink') : null,
    buttons: [{ label: 'Cancel' }, { label: 'Link', primary: true, busyLabel: 'Linking…', onClick: () => link(idIn.value) }],
  });
  await fillMrList(list, { selected: s.mr?.id, onPick: async (m) => { await link(m.id); dlg.close(); } });
}

/** Load the project's open merge requests into `list`; clicking one calls `onPick(item, info)`. Returns the list info (kind, remote, …) or null. */
async function fillMrList(list, { selected, onPick }) {
  try {
    const r = await api('/api/forge/mrs');
    const items = (r.items || []).slice().sort((a, b) => (b.source === r.branch) - (a.source === r.branch));
    const pre = (r.kind === 'glab' ? '!' : '#');
    clear(list).append(h('div', { class: 'muted', style: { fontSize: '12px' } }, `${r.host}/${r.project} · remote ${r.remote} · ${items.length} open`),
      items.length ? null : h('div', { class: 'muted pad' }, 'No open merge requests.'),
      ...items.map(m => h('div', {
        class: `list-row mr-row ${selected === m.id ? 'sel' : ''}`, title: m.url,
        onclick: guard(() => onPick(m, r)),
      },
        h('span', { class: 'mono muted' }, pre + m.id),
        h('span', { class: 'ellipsis grow' }, m.title),
        m.draft ? h('span', { class: 'badge' }, 'draft') : null,
        m.source === r.branch ? h('span', { class: 'badge green', title: 'Its source branch is the checked-out branch' }, 'this branch') : null,
        h('span', { class: 'mono muted', style: { fontSize: '11px' } }, `${m.source} → ${m.target}`),
        m.author ? h('span', { class: 'muted', style: { fontSize: '11px' } }, m.author) : null)));
    return r;
  } catch (e) {
    clear(list).append(h('div', { class: 'warn', style: { whiteSpace: 'pre-wrap' } }, e.message));
    return null;
  }
}

/** Choose an open merge request of this project (or type its number). Resolves to { m, info } or null. */
export function pickMrDialog(selected) {
  return new Promise(res => {
    let done = false, info = null;
    const finish = (v) => { done = true; res(v); dlg.close(); };
    const list = h('div', { class: 'mr-list' }, h('div', { class: 'row muted' }, spinner(14), 'Loading open merge requests…'));
    const idIn = h('input', { type: 'text', placeholder: 'number, e.g. 42', style: { width: '140px' },
      onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); dlg.buttons[1].click(); } } });
    const dlg = modal({
      title: 'Pick merge request', wide: true,
      body: h('div', { class: 'col' }, list, h('div', { class: 'row', style: { marginTop: '6px' } }, h('span', { class: 'muted' }, 'Or by number'), idIn)),
      buttons: [{ label: 'Cancel' }, { label: 'Use', primary: true, onClick: async () => {
        const n = idIn.value.trim().replace(/^[!#]/, '');
        if (!/^\d+$/.test(n)) { toast('Enter the merge request number or pick one from the list', 'warn'); return false; }
        const it = (info?.items || []).find(m => m.id === Number(n));
        if (it) { finish({ m: it, info }); return; }
        toast(`${n} is not in the list of open merge requests`, 'warn');
        return false;
      } }],
      onClose: () => { if (!done) res(null); },
    });
    fillMrList(list, { selected, onPick: (m, r) => finish({ m, info: r }) }).then(r => { info = r; });
  });
}

/** The session's merge request row: link, push accepted, change. */
function mrRow(s) {
  const todo = unpushedAccepted(s).length;
  if (!s.mr) return h('div', { class: 'row wrap' }, h('button', { class: 'btn small', title: 'Link this review to a merge request to post comments to it', onclick: guard(linkMrDialog) }, icon('mergeRequest', 13), 'Link merge request…'));
  const done = (s.comments || []).filter(pushedHere).length;
  return h('div', { class: 'col', style: { gap: '4px' } },
    h('div', { class: 'row mr-link' }, icon('mergeRequest', 13),
      h('a', { href: s.mr.url, target: '_blank', rel: 'noopener', class: 'ellipsis grow', title: `${s.mr.title}\n${s.mr.source} → ${s.mr.target}\n${s.mr.url}` }, `${mrLabel(s.mr)} ${s.mr.title}`),
      h('button', { class: 'iconbtn', title: 'Change or unlink', onclick: guard(linkMrDialog) }, icon('pencil', 13))),
    h('div', { class: 'row wrap' },
      pushButton('all', [icon('push', 13), `Push accepted (${todo})`], () => pushToMr(), { disabled: !todo, title: todo ? 'Post every accepted finding not on the merge request yet' : 'No accepted comments left to post' }),
      done ? h('span', { class: 'muted', style: { fontSize: '12px' } }, `${done} posted`) : null));
}

export function renderComment(c, { onLoc } = {}) {
  const [lbl, color] = statusLabel[c.status] || [c.status, ''];
  const g = (fn) => guard(fn);
  const acts = [];
  const btn = (label, fn, cls = '') => h('button', { class: `btn small ${cls}`, onclick: g(fn) }, label);
  const edit = async () => {
    const t = await promptDlg('Edit comment', null, c.text, { multiline: true, okLabel: 'Save' });
    if (t !== null && t.trim() && t !== c.text) await updateComment(c, { text: t });
  };
  const reply = async () => {
    const t = await promptDlg(c.author === 'agent' ? 'Note for the agent' : 'Reply', 'Sent to the agent with this comment in the next rounds (e.g. why it was rejected)', '', { multiline: true, okLabel: 'Add', placeholder: 'e.g. Intended: the caller already validates this.' });
    if (t && t.trim()) await updateComment(c, { reply: t.trim() });
  };
  const reject = async () => {
    const t = await promptDlg('Reject finding', 'Why? Optional. The agent sees it in the next rounds and will not raise this again.', '', { multiline: true, okLabel: 'Reject', placeholder: 'e.g. Intended behaviour / covered by tests in …' });
    if (t === null) return;
    await updateComment(c, t.trim() ? { status: 'rejected', reply: t.trim() } : { status: 'rejected' });
  };
  if (c.author === 'agent') {
    if (c.status === 'pending') {
      acts.push(btn([icon('check', 13), 'Accept'], () => updateComment(c, { status: 'accepted' })), btn([icon('x', 13), 'Reject…'], reject), btn('Edit', edit));
    } else if (c.status === 'accepted' || c.status === 'rejected') {
      acts.push(btn('Undo', () => updateComment(c, { status: 'pending' })));
      if (c.status === 'accepted') acts.push(btn('Mark resolved', () => updateComment(c, { status: 'resolved' })));
    } else {
      acts.push(btn('Reopen', () => updateComment(c, { status: 'pending' })));
    }
    acts.push(btn(c.status === 'rejected' ? 'Add reason' : 'Add note', reply));
  } else {
    if (c.status === 'open') acts.push(btn('Resolve', () => updateComment(c, { status: 'resolved' })), btn('Edit', edit));
    else acts.push(btn('Reopen', () => updateComment(c, { status: 'open' })));
    if ((c.replies || []).some(r => r.author === 'agent')) acts.push(btn('Reply', reply));
    acts.push(btn('Delete', async () => {
      if (await confirmDlg('Delete comment', 'Delete this comment? (The deletion is kept in the session history.)', { okLabel: 'Delete', danger: true }))
        await api('/api/comment/delete', { sessionId: S.session.id, id: c.id });
    }));
  }
  const inSession = !!(S.session && S.session.comments?.some(x => x.id === c.id));
  if (inSession && S.session.mr && c.status !== 'rejected') {
    if (pushedHere(c)) acts.push(h('a', { class: 'badge green', href: c.pushed.url || S.session.mr.url, target: '_blank', rel: 'noopener', title: `Posted ${c.pushed.mode === 'inline' ? 'on its line' : 'as a general comment'} ${c.pushed.at ? new Date(c.pushed.at).toLocaleString() : ''}` }, `on ${mrLabel(S.session.mr)}`));
    else acts.push(pushButton(c.id, [icon('push', 13), `Push to ${mrLabel(S.session.mr)}`], () => pushToMr([c.id])));
  }
  const nav = inSession && c.file ? h('span', { class: 'cnav-x' },
    h('button', { class: 'iconbtn', title: 'Previous comment (any file)', onclick: guard((e) => { e.stopPropagation(); return app.gotoSessionComment(c, -1); }) }, icon('chevronLeft', 13)),
    h('button', { class: 'iconbtn', title: 'Next comment (any file)', onclick: guard((e) => { e.stopPropagation(); return app.gotoSessionComment(c, 1); }) }, icon('chevronRight', 13))) : null;
  return h('div', { class: `comment ${c.author === 'agent' ? 'agent' : ''} st-${c.status}`, dataset: { cid: c.id } },
    h('div', { class: 'chead' },
      h('span', { class: `badge ${c.author === 'agent' ? 'purple' : 'blue'}` }, c.author === 'agent' ? 'agent' : 'you'),
      c.severity ? h('span', { class: `badge ${c.severity === 'high' ? 'red' : c.severity === 'medium' ? 'yellow' : ''}` }, c.severity) : null,
      h('span', { class: `badge ${color}` }, lbl),
      c.file ? h('span', { class: 'loc', title: 'Open', onclick: onLoc || (() => app.openFile(c.file, c.line, c.endLine)) }, loc(c)) : null,
      h('span', { class: 'muted' }, `round ${c.round || 1}`), nav),
    h('div', { class: 'ctext' }, c.text),
    (c.replies || []).map(r => h('div', { class: `reply ${r.author === 'agent' ? 'agent' : ''}` },
      h('b', null, r.author === 'user' ? 'you' : r.author === 'agent' ? `agent${r.round ? ` (round ${r.round})` : ''}` : r.author),
      r.status ? h('span', { class: `badge ${r.status === 'fixed' ? 'green' : 'yellow'}`, style: { marginLeft: '6px' } }, r.status) : null,
      h('span', null, ': ' + r.text))),
    inSession ? h('div', { class: 'cacts' }, acts) : null);
}

// ------------------------------------------------------------------ sessions

export async function loadActiveSession() {
  const id = S.activeId;
  if (!id) { S.session = null; return; }
  try { S.session = await api(`/api/session?id=${encodeURIComponent(id)}`); }
  catch { S.session = null; S.activeId = ''; }
}

export async function setActive(id) {
  await api('/api/session/activate', { id: id || '' });
  S.activeId = id || '';
  await loadActiveSession();
  await followSessionWorktree();
  app.onSessionChanged();
}

/** A session works in the worktree it was started in (e.g. a review worktree): open that worktree when it is not the one shown. */
export async function followSessionWorktree(s = S.session) {
  const w = s?.worktree;
  if (!w || w === S.state.root || s.status === 'closed' || !(S.state.worktrees || []).some(x => x.path === w)) return;
  await app.switchWorktree(w);
}

async function branchesForSelect() {
  try {
    const b = await api('/api/git/branches');
    return [...b.local.map(x => x.name), ...b.remote.map(x => x.name)];
  } catch { return []; }
}

export async function newSessionDialog(kind = 'review') {
  const [names, base] = await Promise.all([branchesForSelect(), api('/api/git/defaultbase').catch(() => ({ base: '' }))]);
  const forge = kind === 'review' && S.settings?.merged?.forgeCli && S.settings.merged.forgeCli !== 'off';
  return new Promise(res => {
    const title = h('input', { type: 'text', placeholder: kind === 'review' ? `Review ${S.state.branch}` : 'Short title', autofocus: true });
    const baseIn = h('input', { type: 'text', value: base.base, list: 'dl-branches' });
    const branchIn = h('input', { type: 'text', value: S.state.branch, list: 'dl-branches', placeholder: S.state.branch });
    const dl = h('datalist', { id: 'dl-branches' }, names.map(n => h('option', { value: n })));
    const details = kind === 'implement' ? h('textarea', { rows: 10, placeholder: 'Describe what should be implemented…' }) : null;
    let picked = null;  // { m, info } from the merge request list
    let autoTitle = '';
    const mrInfo = h('span', { class: 'ellipsis grow muted' });
    const mrClear = h('button', { class: 'iconbtn', title: 'Do not use a merge request', style: { display: 'none' } }, icon('x', 13));
    const showPicked = () => {
      const pre = picked?.info.kind === 'glab' ? '!' : '#';
      mrInfo.textContent = picked ? `${pre}${picked.m.id} ${picked.m.title} (${picked.m.source} → ${picked.m.target})` : 'Pick an open merge request to review its source branch against its target.';
      mrInfo.classList.toggle('muted', !picked);
      mrClear.style.display = picked ? '' : 'none';
      branchIn.disabled = !!picked;
    };
    mrClear.onclick = () => { picked = null; branchIn.value = S.state.branch; baseIn.value = base.base; if (title.value === autoTitle) title.value = ''; showPicked(); };
    const pickBtn = h('button', { class: 'btn small', onclick: guard(async () => {
      const p = await pickMrDialog(picked?.m.id);
      if (!p) return;
      picked = p;
      branchIn.value = p.m.source;
      baseIn.value = `${p.info.remote}/${p.m.target}`;
      if (!title.value.trim() || title.value === autoTitle) title.value = autoTitle = `Review ${p.info.kind === 'glab' ? '!' : '#'}${p.m.id} ${p.m.title}`;
      showPicked();
    }) }, icon('mergeRequest', 13), 'Pick merge request…');
    showPicked();
    let done = false;
    modal({
      title: kind === 'implement' ? 'New implementation session' : 'New review session',
      body: [
        h('label', { class: 'field' }, h('span', null, 'Title'), title),
        details ? h('label', { class: 'field' }, h('span', null, 'Implementation details (becomes $DETAILS)'), details) : null,
        forge ? h('div', { class: 'field' }, h('span', null, 'Merge request'), h('div', { class: 'row' }, pickBtn, mrInfo, mrClear)) : null,
        h('label', { class: 'field' }, h('span', null, 'Work branch (another branch opens in its own worktree; your checkout and its changes stay as they are)'), branchIn),
        h('label', { class: 'field' }, h('span', null, 'Base branch / ref (the agent reviews base...HEAD plus uncommitted work)'), baseIn, dl),
        h('div', { class: 'hint' }, 'A session gets its own GUID folder in .agentdesk/sessions with the full history: prompts, steering, terminal output, comments and their status changes. A worktree made for the session is offered for removal when you close it.'),
      ],
      buttons: [{ label: 'Cancel' }, {
        label: 'Create', primary: true, busyLabel: 'Preparing…', onClick: async () => {
          if (details && !details.value.trim()) { toast('Please describe the implementation', 'warn'); return false; }
          const want = branchIn.value.trim();
          let own = '';
          if (picked || (want && want !== S.state.branch)) {
            const r = await api('/api/review/worktree', picked ? { mr: picked.m.id } : { branch: want });
            if (r.warning) toast(r.warning, 'warn', 9000);
            if (r.path !== S.state.root) {
              await app.switchWorktree(r.path);
              if (S.state.root !== r.path) return false;  // switching was cancelled (unsaved files)
            }
            if (r.created) own = r.path;
          }
          const s = await api('/api/session/new', { kind, title: title.value, base: baseIn.value.trim(), details: details ? details.value : '', ownWorktree: own });
          if (picked) await api('/api/forge/link', { sessionId: s.id, id: picked.m.id });
          done = true;
          await setActive(s.id);
          res(S.session);
        },
      }],
      onClose: () => { if (!done) res(null); },
    });
  });
}

/** Close session `s`; when it made its own worktree, offer to remove it. */
export async function closeSession(s) {
  await api('/api/session/update', { id: s.id, status: 'closed' });
  await setActive('');
  if (s.ownWorktree) await removeSessionWorktree(s, { ask: true });
}

/** Remove the worktree review session `s` created (the branch stays). */
export async function removeSessionWorktree(s, { ask = false } = {}) {
  const path = s.ownWorktree;
  if (ask && !await confirmDlg('Remove review worktree', `Remove the worktree this review created?\n\n${path}\n\nThe branch ${s.branch} is kept.`, { okLabel: 'Remove', cancelLabel: 'Keep' })) return false;
  if (S.state.root === path) {
    await app.switchWorktree(S.state.home);
    if (S.state.root === path) return false;
  }
  let r = await api('/api/review/worktree-remove', { sessionId: s.id });
  if (r.dirty) {
    const list = r.changes.slice(0, 15).join('\n') + (r.changes.length > 15 ? `\n… ${r.changes.length - 15} more` : '');
    if (!await confirmDlg('Worktree has changes', `${path} has changes that are not committed:\n\n${list}\n\nRemove it anyway? These changes are lost.`, { okLabel: 'Remove anyway', danger: true })) return false;
    r = await api('/api/review/worktree-remove', { sessionId: s.id, force: true });
  }
  toast(`Removed worktree ${path}`, 'ok');
  await app.reloadState();
  return true;
}

export async function ensureSession(kind = 'review', why = 'Comments belong to a review session.') {
  if (S.session && S.session.status !== 'closed') return S.session;
  const ok = await confirmDlg('No active session', `${why} Start a new review session now?`, { okLabel: 'Start review session' });
  if (!ok) return null;
  return newSessionDialog(kind);
}

// ------------------------------------------------------------------ reviewed files

/** 'yes' = marked reviewed and unchanged since, 'stale' = marked but the file changed since, '' = not marked. */
export function reviewedState(f) {
  const m = S.session && S.session.reviewed;
  if (!m || m[f.path] === undefined) return '';
  return m[f.path] === (f.fp || '') ? 'yes' : 'stale';
}

/** Mark (or unmark) compare/changes entries `{path, fp}` as reviewed in the active session. */
export async function setReviewed(files, on) {
  const s = await ensureSession('review', 'Reviewed marks are kept in a review session.');
  if (!s) return false;
  await api('/api/session/update', on
    ? { id: s.id, reviewed: files.map(f => ({ path: f.path, fp: f.fp || '' })) }
    : { id: s.id, unreviewed: files.map(f => f.path) });
  // optimistic local update; the server event reloads the session shortly after
  if (S.session && S.session.id === s.id) {
    const m = { ...(S.session.reviewed || {}) };
    for (const f of files) { if (on) m[f.path] = f.fp || ''; else delete m[f.path]; }
    S.session.reviewed = m;
  }
  return true;
}

/** Round check button used in file lists: toggles the reviewed mark; `after(on)` runs once it is saved. */
export function reviewedToggle(f, after) {
  const st = reviewedState(f);
  return h('button', {
    class: `rv-toggle ${st}`,
    title: st === 'yes' ? 'Reviewed. Click to mark as not reviewed' : st === 'stale' ? 'Changed since you marked it reviewed. Click to mark reviewed again' : 'Mark as reviewed',
    onclick: guard(async (e) => { e.stopPropagation(); const on = st !== 'yes'; if (await setReviewed([f], on)) after && after(on); }),
  }, icon('check', 12));
}

/** Split into [with open comments, to review, reviewed], keeping order. A file with open comments stays in the first group even when reviewed. */
export function groupFiles(files, openCounts) {
  const commented = [], todo = [], done = [];
  for (const f of files) (openCounts.get(f.path) ? commented : reviewedState(f) === 'yes' ? done : todo).push(f);
  // in the folder view, keep the order the tree shows (folders first), so next/previous file follows the screen
  if (fileListMode() === 'tree') for (const g of [commented, todo, done]) g.sort((a, b) => treeCmp(a.path, b.path));
  return [commented, todo, done];
}

// ------------------------------------------------------------------ changed files: flat list or folder tree

/** 'list' (full paths) or 'tree' (grouped in folders); one choice for the Review panel and compare views. */
export const fileListMode = () => lsGet('fileListMode', 'list') === 'tree' ? 'tree' : 'list';

/** Small List / Folders switch; `onChange()` redraws. */
export function fileModeToggle(onChange) {
  const b = (mode, ic, title) => h('button', { class: fileListMode() === mode ? 'on' : '', title,
    onclick: (e) => { e.stopPropagation(); if (fileListMode() !== mode) { lsSet('fileListMode', mode); onChange(); app.onFileListMode?.(); } } }, icon(ic, 13));
  return h('span', { class: 'seg mini' }, b('list', 'listFlat', 'Flat list with full paths'), b('tree', 'folder', 'Grouped in folders'));
}

/** Tree order: folders before files at each level, then by name. */
function treeCmp(a, b) {
  const x = a.split('/'), y = b.split('/');
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    if (x[i] === y[i]) continue;
    const xd = i < x.length - 1, yd = i < y.length - 1;
    if (xd !== yd) return xd ? -1 : 1;
    return x[i].localeCompare(y[i], undefined, { numeric: true, sensitivity: 'base' });
  }
  return x.length - y.length;
}

const foldedDirs = new Set(lsGet('fileTree.folded', []));

/** Rows for `files` as a folder tree (single-child folders joined like "src/app"). `row(f, {depth, tree})` draws a file. */
function treeRows(key, files, row, onToggle) {
  const root = { dirs: new Map(), files: [] };
  for (const f of files) {
    const parts = f.path.split('/');
    let n = root;
    for (const d of parts.slice(0, -1)) {
      if (!n.dirs.has(d)) n.dirs.set(d, { dirs: new Map(), files: [] });
      n = n.dirs.get(d);
    }
    n.files.push(f);
  }
  const count = (n) => n.files.length + [...n.dirs.values()].reduce((k, d) => k + count(d), 0);
  const out = [];
  const walk = (n, depth, prefix) => {
    for (const [name0, d0] of [...n.dirs].sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true, sensitivity: 'base' }))) {
      let name = name0, d = d0;
      while (d.files.length === 0 && d.dirs.size === 1) { const [[k, v]] = d.dirs; name += '/' + k; d = v; }
      const path = prefix + name;
      const id = `${key}|${path}`;
      const folded = foldedDirs.has(id);
      out.push(h('div', { class: 'tree-dir', style: { paddingLeft: `${10 + depth * 14}px` }, title: path,
        onclick: () => { if (folded) foldedDirs.delete(id); else foldedDirs.add(id); lsSet('fileTree.folded', [...foldedDirs]); onToggle(); } },
        icon(folded ? 'chevronRight' : 'chevronDown', 12), icon('folder', 13), h('span', { class: 'ellipsis grow' }, name), h('span', { class: 'muted' }, String(count(d)))));
      if (!folded) walk(d, depth + 1, path + '/');
    }
    for (const f of n.files) {
      const el = row(f, { tree: true, depth });
      el.style.marginLeft = `${4 + depth * 14}px`;
      out.push(el);
    }
  };
  walk(root, 0, '');
  return out;
}

/** The compare tab shows `path` of `spec`: highlight it in the Review panel's file list when that is the session's comparison. */
export function markCompareSelection(spec, path) {
  S.compareSel = { label: compareLabel(spec), path };
  const mine = S.sessionCompare && compareLabel(S.sessionCompare) === S.compareSel.label;
  for (const r of document.querySelectorAll('.rv-changes .list-row[data-path]')) r.classList.toggle('sel', mine && r.dataset.path === path);
}

/** True when `spec` is what the active review session reviews (its file list is in the Review panel). */
export const isSessionCompare = (spec) => !!S.sessionCompare && compareLabel({ dots: 3, ...S.sessionCompare }) === compareLabel({ dots: 3, ...spec });

/** The next file still to review after `f` in `order` (wrapping around), or null. */
export function nextToReview(order, f) {
  const i = order.findIndex(x => x.path === f.path);
  return [...order.slice(i + 1), ...order.slice(0, Math.max(0, i))].find(x => x.path !== f.path && reviewedState(x) !== 'yes') || null;
}

/** Foldable file group ("With comments", "Changed files", "Reviewed"); folded state remembered per key. */
export function fileGroup({ key, title, files, row, onToggle, actions = null, empty = '' }) {
  const open = lsGet(key, true);
  const wrap = h('div', { class: 'rv-group' });
  wrap.append(h('div', { class: 'rv-group-head', title: open ? 'Fold' : 'Unfold', onclick: () => { lsSet(key, !open); onToggle(); } },
    icon(open ? 'chevronDown' : 'chevronRight', 12), h('span', { class: 'grow' }, `${title} (${files.length})`), files.length ? actions : null));
  if (open) {
    if (files.length && fileListMode() === 'tree') wrap.append(...treeRows(key, files, row, onToggle));
    else if (files.length) for (const f of files) wrap.append(row(f, { tree: false, depth: 0 }));
    else if (empty) wrap.append(h('div', { class: 'rv-empty muted' }, empty));
  }
  return wrap;
}

/** The three groups in display order. */
export function fileGroups(prefix, [commented, todo, done], row, onToggle) {
  return [
    fileGroup({ key: `${prefix}.comments`, title: 'With comments', files: commented, row, onToggle, empty: 'No files with open comments.' }),
    fileGroup({ key: `${prefix}.changed`, title: 'Changed files', files: todo, row, onToggle, empty: commented.length + done.length ? 'Nothing left to review.' : 'No changes.' }),
    fileGroup({ key: `${prefix}.reviewed`, title: 'Reviewed', files: done, row, onToggle, empty: 'No files marked reviewed yet.',
      actions: h('button', { class: 'iconbtn', title: 'Mark all as not reviewed', onclick: guard(async (e) => { e.stopPropagation(); if (await setReviewed(done, false)) onToggle(); }) }, icon('undo', 12)) }),
  ];
}

export async function addCommentFlow({ file, line, endLine = 0, side = 'new', snippet = '', ref = '', oldRef = '', oldFile = '', onAdded }) {
  const s = await ensureSession('review');
  if (!s) return;
  const ta = h('textarea', { rows: 6, placeholder: 'Your review comment… (Ctrl/Cmd+Enter to add)', autofocus: true });
  modal({
    title: h('span', null, 'Comment on ', h('span', { class: 'mono' }, `${file}:${line}${endLine > line ? '-' + endLine : ''}${side === 'old' ? ' (old)' : ref ? ` @ ${ref}` : ''}`)),
    body: [snippet ? h('pre', { class: 'block', style: { maxHeight: '160px' } }, snippet) : null, ta,
      h('div', { class: 'hint' }, `Session: ${s.title}`)],
    buttons: [{ label: 'Cancel' }, {
      label: 'Add comment', primary: true, onClick: async () => {
        if (!ta.value.trim()) return false;
        await api('/api/comment/add', { sessionId: s.id, file, line, endLine, side, text: ta.value, snippet, ref, oldRef, oldFile });
        if (onAdded) await onAdded();
      },
    }],
  });
}

// ------------------------------------------------------------------ hooks

export async function runHooks(event, vars = {}, sessionId = '') {
  const hooks = (S.settings?.merged?.hooks || []).filter(x => x.event === event && x.enabled !== false);
  for (const hk of hooks) {
    const { cols, rows } = app.terms.size();
    const info = await api('/api/hook/run', { hookId: hk.id, event, vars, sessionId, cols, rows });
    await app.terms.add(info, true);
    const wait = hk.blocking !== false && event.startsWith('pre-');
    if (!wait) continue;
    const close = toast(`Waiting for ${event} hook "${hk.name || hk.command}" to finish…`, 'info', 0);
    const code = await app.terms.waitExit(info.id);
    close();
    if (code !== 0) {
      const go = await confirmDlg('Hook failed', `${event} hook "${hk.name || hk.command}" exited with code ${code}.\nContinue anyway?`, { okLabel: 'Continue anyway', danger: true });
      if (!go) throw new Error(`${event} hook failed (exit ${code})`);
    }
  }
}

// ------------------------------------------------------------------ runs

const ACTION_LABEL = { review: 'Review', fix: 'Fix', implement: 'Implement', adapt: 'Adapt / improve steering' };

/**
 * Ask for the task requirements of review session `s` (what the change should do), saved as the session's
 * details and given to the agent in every review round. Before the first review (`first`), Skip goes on without.
 * Resolves false only when cancelled.
 */
export function requirementsDialog(s, { first = false } = {}) {
  const pre = s.details || s.mr?.description || '';
  const ta = h('textarea', { rows: 12, placeholder: 'e.g. the ticket text, acceptance criteria, what must not change…', autofocus: true }, pre);
  ta.value = pre;
  return new Promise(res => {
    let done = false;
    const save = async () => {
      const v = ta.value.trim();
      if (v !== (s.details || '').trim()) {
        await api('/api/session/update', { id: s.id, details: v });
        await loadActiveSession();
      }
      done = true; res(true);
    };
    modal({
      title: first ? 'Task requirements for this review' : 'Task requirements',
      wide: true,
      body: [h('div', { class: 'hint' }, 'What should these changes do? The agent checks the changes against this and reports anything missing or different. It is kept with the session and used in every review round.'
          + (!s.details && s.mr?.description ? ` Prefilled from the description of ${mrLabel(s.mr)}.` : '')), ta],
      buttons: [
        { label: 'Cancel' },
        first ? { label: 'Skip', onClick: () => { done = true; res(true); } } : null,
        { label: first ? 'Start review' : 'Save', primary: true, onClick: save },
      ].filter(Boolean),
      onClose: () => { if (!done) res(false); },
    });
    ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); ta.closest('.modal')?.querySelector('.modal-foot .btn.primary, button.primary')?.click(); } });
  });
}

export async function runAction(action) {
  let s = S.session;
  let details = '';
  if (action !== 'adapt') await followSessionWorktree(s);  // show the folder the agent works in
  if (action === 'adapt') {
    const ok = await confirmDlg('Adapt / Improve', `The agent will read the last ${S.settings?.merged?.adaptSessionCount || 10} sessions (prompts, your comments, accepted/rejected findings, agent summaries) and suggest 10 improvements to the steering rules. You choose which ones to apply.`, { okLabel: 'Prepare prompt' });
    if (!ok) return;
    s = await api('/api/session/new', { kind: 'adapt' });
  } else if (action === 'implement') {
    if (!s || s.kind !== 'implement' || s.status === 'closed') {
      s = await newSessionDialog('implement');
      if (!s) return;
    } else {
      const d = await promptDlg('Continue implementation', 'Additional instructions for this round (optional — original task is kept)', '', { multiline: true, okLabel: 'Next' });
      if (d === null) return;
      details = d.trim() ? `${s.details}\n\nAdditional instructions:\n${d}` : '';
    }
  } else {
    if (!s || s.status === 'closed') { s = await ensureSession('review'); if (!s) return; }
    if (action === 'review' && !(s.rounds || []).some(r => r.action === 'review')) {
      if (!await requirementsDialog(s, { first: true })) return;
      s = S.session || s;
    }
    if (action === 'fix') {
      const n = (s.comments || []).filter(c => (c.author === 'user' && c.status === 'open') || (c.author === 'agent' && c.status === 'accepted')).length;
      if (!n && !await confirmDlg('Nothing to fix', 'There are no open comments or accepted agent findings in this session. Run fix anyway?', { okLabel: 'Run anyway' })) return;
    }
  }
  await runHooks(`pre-${action}`, { SESSION_ID: s.id }, s.id);
  let pv = null;
  const launch = async (promptText) => {
    const { cols, rows } = app.terms.size();
    const body = { sessionId: s.id, action, details, cols, rows };
    if (promptText !== null && pv && promptText !== pv.prompt) body.prompt = promptText;
    const r = await api('/api/run/start', body);
    for (const w of r.warnings || []) toast(w, 'warn', 9000);
    await app.terms.add(r.term, true);
    if (action === 'adapt') app.openSession(s.id);
    runHooks(`post-${action}`, { SESSION_ID: s.id }, s.id).catch(() => {});
  };
  if (lsGet('skipPreview', false)) {
    const done = toast(h('span', { class: 'row', style: { gap: '8px' } }, spinner(13), `Launching ${action}…`), 'info', 0);
    try { return await launch(null); } finally { done(); }
  }
  // open the dialog at once; the prompt (git compare, comments, history) is filled in when ready
  const skip = h('input', { type: 'checkbox' });
  const dlg = modal({
    title: `${ACTION_LABEL[action]}`,
    xwide: true,
    body: h('div', { class: 'loading-block' }, spinner(18), h('div', null, h('div', null, 'Preparing the prompt…'),
      h('div', { class: 'muted', style: { fontSize: '12px' } }, 'Collecting the changes, comments, history and steering.'))),
    footLeft: h('label', { class: 'chk' }, skip, 'Don\'t show this preview again'),
    buttons: [{ label: 'Cancel' }, {
      label: `Launch ${action}`, busyLabel: 'Launching…', primary: true, disabled: true, onClick: async () => {
        if (skip.checked) lsSet('skipPreview', true);
        await launch(dlg.ta ? dlg.ta.value : null);
      },
    }],
  });
  try {
    pv = await api('/api/run/preview', { sessionId: s.id, action, details });
  } catch (e) {
    clear(dlg.body).append(h('div', { class: 'warn' }, `Could not prepare the prompt: ${e.message}`));
    return;
  }
  if (!dlg.el.isConnected) return; // cancelled while preparing
  dlg.el.querySelector('.modal-head').textContent = `${ACTION_LABEL[action]} — round ${pv.round}`;
  dlg.ta = h('textarea', { class: 'prompt', value: pv.prompt, spellcheck: 'false' });
  clear(dlg.body).append(
    h('table', { class: 'kv' },
      h('tr', null, h('td', null, 'Session'), h('td', null, s.title)),
      h('tr', null, h('td', null, 'Command'), h('td', { class: 'mono' }, pv.commandTemplate)),
      action !== 'adapt' ? h('tr', null, h('td', null, 'Comparing'), h('td', { class: 'mono' }, compareLabel(pv.compare) || pv.base)) : null,
      h('tr', null, h('td', null, 'Comments included'), h('td', null, String(pv.comments)))),
    (pv.warnings || []).map(w => h('div', { class: 'warn' }, 'Warning: ' + w)),
    h('div', { class: 'hint' }, 'This is the exact $PROMPT (template + comments + history + steering). Edit it if needed — the version you launch is stored in the session.'),
    dlg.ta);
  dlg.buttons[1].disabled = false;
  dlg.ta.focus();
}

// ------------------------------------------------------------------ sidebar: active session

export class ReviewPanel {
  constructor() {
    this.el = h('div', { class: 'col', style: { height: '100%', gap: '0' } });
    this.filter = lsGet('commentFilter', 'active');
    this.changes = null;
  }

  async refreshChanges() {
    const s = S.session;
    if (!s || s.kind === 'adapt' || !S.state.isRepo) { this.changes = null; S.sessionCompare = null; app.syncCompareTabs && app.syncCompareTabs(); return; }
    const spec = s.compare && s.compare.from ? s.compare : { from: s.base || (await api('/api/git/defaultbase')).base, to: '', dots: 3 };
    try { this.changes = { spec, ...(await api(`/api/git/compare?${qs(spec)}`)) }; } catch (e) { this.changes = { spec, files: [], error: e.message }; }
    S.sessionCompare = { ...spec, from: this.changes.from || spec.from };
    app.syncCompareTabs && app.syncCompareTabs();
  }

  async render(refetch = true) {
    if (refetch) await this.refreshChanges();
    const s = S.session;
    clear(this.el);
    const head = h('div', { class: 'side-head' }, h('span', { class: 'grow' }, 'Review session'),
      h('button', { class: 'iconbtn', title: 'New review session', onclick: guard(() => newSessionDialog('review')) }, icon('plus')),
      h('button', { class: 'iconbtn', title: 'Refresh', onclick: guard(async () => { await loadActiveSession(); await this.render(); }) }, icon('refresh')));
    this.el.append(head);
    const body = h('div', { class: 'side-body' });
    this.el.append(body);
    if (!s) {
      body.append(h('div', { class: 'pad col' },
        h('div', { class: 'muted' }, 'No active session. Start one, then click line numbers in files or diffs to leave comments. Review sends them to the agent.'),
        h('button', { class: 'btn primary', onclick: guard(() => newSessionDialog('review')) }, 'Start review session'),
        h('button', { class: 'btn', onclick: guard(() => runAction('implement')) }, 'New implementation…'),
        h('button', { class: 'btn', onclick: () => app.showView('history') }, 'Resume an earlier session…')));
      return;
    }
    const comments = s.comments || [];
    const fixable = comments.filter(c => (c.author === 'user' && c.status === 'open') || (c.author === 'agent' && c.status === 'accepted')).length;
    const pending = comments.filter(c => c.author === 'agent' && c.status === 'pending');
    const running = (s.rounds || []).some(r => r.status === 'running' && r.termAlive);
    const kindBadge = { review: 'blue', implement: 'green', adapt: 'purple' }[s.kind] || '';
    body.append(section(`Session · ${s.title}`, h('div', { class: 'pad col', style: { paddingTop: '2px' } },
      h('div', { class: 'row' }, h('span', { class: `badge ${kindBadge}` }, s.kind), s.status === 'closed' ? h('span', { class: 'badge' }, 'closed') : null,
        running ? h('span', { class: 'badge yellow' }, 'agent running') : null),
      h('div', { style: { fontWeight: 600, cursor: 'pointer' }, title: 'Rename', onclick: guard(async () => {
        const t = await promptDlg('Rename session', 'Title', s.title);
        if (t && t.trim()) await api('/api/session/update', { id: s.id, title: t.trim() });
      }) }, s.title),
      s.details ? h('div', { class: 'dim', style: { whiteSpace: 'pre-wrap', maxHeight: '90px', overflow: 'auto', fontSize: '12px' } }, s.details) : null,
      s.kind !== 'adapt' ? h('div', { class: 'row muted', style: { fontSize: '12px' } }, `⎇ ${s.branch || '?'}  ·  base `,
        h('a', { href: '#', onclick: guard(async (e) => {
          e.preventDefault();
          const b = await promptDlg('Base ref', 'Compare against (branch, tag or commit)', s.base || '');
          if (b !== null) await api('/api/session/update', { id: s.id, base: b.trim() });
        }) }, s.base || '(default)')) : null,
      h('div', { class: 'row wrap' },
        s.kind === 'implement'
          ? h('button', { class: 'btn impl primary', onclick: guard(() => runAction('implement')) }, (s.rounds || []).length ? [icon('play', 14), 'Continue'] : [icon('play', 14), 'Implement'])
          : h('button', { class: 'btn review primary', onclick: guard(() => runAction('review')) }, (s.rounds || []).some(r => r.action === 'review') ? [icon('play', 14), 'Re-review'] : [icon('play', 14), 'Review']),
        h('button', { class: 'btn fix', onclick: guard(() => runAction('fix')), title: 'Send open comments + accepted findings to the agent to fix' }, icon('pencil', 14), `Fix (${fixable})`),
        s.kind === 'implement' ? h('button', { class: 'btn review', onclick: guard(() => runAction('review')) }, 'Review') : null),
      s.kind !== 'adapt' && S.settings?.merged?.forgeCli && S.settings.merged.forgeCli !== 'off' ? mrRow(s) : null,
      h('div', { class: 'row wrap' },
        h('button', { class: 'btn small', onclick: () => app.openSession(s.id) }, 'History & details'),
        s.kind === 'review' ? h('button', { class: `btn small ${s.details ? '' : 'ghost'}`, title: s.details ? `Task requirements:\n${s.details.slice(0, 400)}` : 'Add the task requirements the review checks the changes against', onclick: guard(() => requirementsDialog(s)) }, 'Requirements') : null,
        s.status !== 'closed'
          ? h('button', { class: 'btn small', onclick: guard(() => closeSession(s)) }, 'Close session')
          : h('button', { class: 'btn small', onclick: guard(() => api('/api/session/update', { id: s.id, status: 'active' })) }, 'Reopen'),
        s.status === 'closed' && s.ownWorktree ? h('button', { class: 'btn small', title: s.ownWorktree, onclick: guard(() => removeSessionWorktree(s, { ask: true })) }, 'Remove worktree') : null)), { key: 'session' }));

    // rounds
    if ((s.rounds || []).length) {
      const list = h('div');
      for (const r of [...s.rounds].reverse()) {
        const st = r.status === 'running' ? (r.termAlive ? ['running', 'yellow'] : ['detached', '']) : r.exitCode === 0 ? ['done', 'green'] : ['exit ' + r.exitCode, 'red'];
        list.append(h('div', { class: 'list-row', onclick: () => app.openSession(s.id) },
          h('span', { class: 'mono muted' }, `#${r.n}`), h('span', null, r.action), h('span', { class: `badge ${st[1]}` }, st[0]),
          r.response && (r.response.summary || r.response.text) ? h('span', { class: 'badge blue', title: r.response.summary || r.response.text }, 'response') : null,
          h('span', { class: 'grow' }), h('span', { class: 'muted', style: { fontSize: '11px' } }, ago(r.started)),
          h('span', { class: 'acts' },
            r.termAlive ? h('button', { class: 'iconbtn', title: 'Show terminal', onclick: (e) => { e.stopPropagation(); app.terms.show(r.termId); } }, icon('terminal')) : null,
            h('button', { class: 'iconbtn', title: 'Re-import response file', onclick: guard(async (e) => { e.stopPropagation(); const x = await api('/api/run/import', { sessionId: s.id, round: r.n }); toast(x.imported ? 'Response imported' : 'No response file yet', x.imported ? 'ok' : 'warn'); }) }, icon('download')))));
      }
      body.append(section(`Rounds (${s.rounds.length})`, list, { key: 'rounds' }));
    }

    // what this session reviews + changed files
    if (this.changes) {
      const spec = this.changes.spec;
      const files = this.changes.files || [];
      const list = h('div', { class: 'rv-changes' });
      list.append(h('div', { class: 'pad col', style: { paddingTop: '2px', gap: '4px' } },
        h('div', { class: 'row wrap', style: { fontSize: '12px' } },
          h('span', { class: 'muted' }, 'Reviewing'), h('span', { class: 'mono', style: { color: 'var(--fg)' } }, compareLabel(spec)),
          h('span', { class: 'add' }, `+${this.changes.add || 0}`), h('span', { class: 'del' }, `−${this.changes.del || 0}`)),
        h('div', { class: 'row wrap' },
          h('button', { class: 'btn small', onclick: () => app.openCompare(spec) }, icon('diff', 13), 'Open compare view'),
          h('button', { class: 'btn small', onclick: guard(() => import('./git.js').then(m => m.compareDialog(spec.from, spec.to, { dots: spec.dots, forSession: true }))) }, 'Change…'),
          s.compare && s.compare.from ? h('button', { class: 'btn small ghost', title: 'Back to base vs working tree', onclick: guard(() => api('/api/session/update', { id: s.id, resetCompare: true })) }, 'Reset') : null)));
      if (this.changes.error) list.append(h('div', { class: 'pad warn' }, this.changes.error));
      const ref = spec.to || '';
      const redraw = () => this.render(false);
      const openCounts = openCommentCounts(ref);
      const groups = groupFiles(files, openCounts);
      const order = groups.flat();
      const afterMark = (f) => (on) => {
        const next = on && nextToReview(order, f);
        if (next) app.openCompare(spec, next.path);
        redraw();
      };
      const row = (f, { tree } = {}) => {
        const st = reviewedState(f);
        const sel = S.compareSel && S.compareSel.label === compareLabel(S.sessionCompare) && S.compareSel.path === f.path;
        return h('div', { class: `list-row ${st === 'yes' ? 'rv-done' : ''} ${sel ? 'sel' : ''}`, title: f.path, 'data-path': f.path, onclick: () => app.openCompare(spec, f.path) },
          reviewedToggle(f, afterMark(f)),
          h('span', { class: `stc st-${f.status === '?' ? 'A' : f.status}` }, f.status === '?' ? 'U' : f.status),
          h('span', { class: 'path grow' }, tree ? f.path.split('/').pop() : f.path), commentBadge(openCounts.get(f.path)),
          st === 'stale' ? h('span', { class: 'badge yellow', title: 'Changed since you marked it reviewed' }, 'changed') : null,
          f.add >= 0 ? h('span', { class: 'cmp-counts' }, h('span', { class: 'add' }, `+${f.add}`), h('span', { class: 'del' }, `−${f.del}`)) : null,
          !spec.to ? h('span', { class: 'acts' }, h('button', { class: 'iconbtn', title: 'Open file', onclick: (e) => { e.stopPropagation(); app.openFile(f.path); } }, icon('external'))) : null);
      };
      const done = groups[2];
      if (!files.length && !this.changes.error) list.append(h('div', { class: 'pad muted' }, 'No changes in this comparison.'));
      else list.append(...fileGroups('fileGroup.panel', groups, row, redraw));
      body.append(section(`Changes (${done.length ? `${done.length}/${files.length} reviewed` : files.length})`, list, { key: 'changes', actions: files.length ? [fileModeToggle(redraw)] : [] }));
    }

    // comments
    const filters = { active: 'Active', all: 'All', open: 'Open', pending: 'Needs triage', accepted: 'Accepted', rejected: 'Rejected', resolved: 'Resolved' };
    const shown = comments.filter(c => this.filter === 'all' ? true : this.filter === 'active' ? ['open', 'pending', 'accepted'].includes(c.status) : c.status === this.filter);
    const sel = h('select', { onchange: (e) => { this.filter = e.target.value; lsSet('commentFilter', this.filter); this.render(false); } },
      Object.entries(filters).map(([k, v]) => h('option', { value: k, selected: k === this.filter }, v)));
    const clist = h('div');
    clist.append(h('div', { class: 'row pad', style: { paddingBottom: '0' } }, sel, h('span', { class: 'grow' }),
      pending.length ? h('button', { class: 'btn small', onclick: guard(async () => { for (const c of pending) await updateComment(c, { status: 'accepted' }); }) }, `Accept all (${pending.length})`) : null,
      pending.length ? h('button', { class: 'btn small', onclick: guard(async () => { if (await confirmDlg('Reject all', `Reject ${pending.length} pending agent findings?`, { danger: true, okLabel: 'Reject all' })) for (const c of pending) await updateComment(c, { status: 'rejected' }); }) }, 'Reject all') : null));
    const byFile = new Map();
    for (const c of shown.sort((a, b) => (a.file || '').localeCompare(b.file || '') || (a.line || 0) - (b.line || 0))) {
      const k = c.file || '(general)';
      if (!byFile.has(k)) byFile.set(k, []);
      byFile.get(k).push(c);
    }
    if (!shown.length) clist.append(h('div', { class: 'pad muted' }, comments.length ? 'No comments match the filter.' : 'No comments yet. Click a line number in a file or diff to add one.'));
    for (const [file, list] of byFile) {
      clist.append(h('div', { class: 'list-row', style: { fontWeight: 600, fontSize: '12px' }, title: 'Open the file at its first comment', onclick: () => file !== '(general)' && app.openFile(file, (list.find(c => c.line > 0) || {}).line) }, h('span', { class: 'path grow' }, file)));
      list.forEach(c => clist.append(renderComment(c)));
    }
    body.append(section(`Comments (${comments.length})`, clist, {
      key: 'comments',
      actions: [h('button', { class: 'iconbtn', title: 'Add general comment', onclick: guard(async () => {
        const t = await promptDlg('General comment', 'Not tied to a line', '', { multiline: true });
        if (t && t.trim()) await api('/api/comment/add', { sessionId: s.id, file: '', line: 0, text: t });
      }) }, icon('plus'))],
    }));
  }
}

// ------------------------------------------------------------------ sidebar: history

export class HistoryPanel {
  constructor() { this.el = h('div', { class: 'col', style: { height: '100%', gap: '0' } }); this.q = ''; }
  async render() {
    const list = await api('/api/sessions');
    clear(this.el);
    this.el.append(h('div', { class: 'side-head' }, h('span', { class: 'grow' }, 'Sessions'),
      h('button', { class: 'iconbtn', title: 'Clean up sessions older than retentionDays', onclick: guard(async () => { const r = await api('/api/cleanup', {}); toast(`Removed ${r.removed} old session(s)`); this.render(); }) }, icon('eraser')),
      h('button', { class: 'iconbtn', title: 'Refresh', onclick: guard(() => this.render()) }, icon('refresh'))));
    const body = h('div', { class: 'side-body' });
    const results = h('div');
    const draw = () => {
      clear(results);
      const q = this.q.toLowerCase();
      const shown = list.filter(s => !q || s.title.toLowerCase().includes(q) || s.kind.includes(q) || (s.branch || '').toLowerCase().includes(q));
      if (!shown.length) results.append(h('div', { class: 'pad muted' }, 'No sessions.'));
      for (const s of shown) {
        const active = s.id === S.activeId;
        results.append(h('div', { class: 'list-row', style: { alignItems: 'flex-start', flexDirection: 'column', gap: '2px', background: active ? '#24324d' : '' }, onclick: () => app.openSession(s.id) },
          h('div', { class: 'row', style: { width: '100%' } },
            h('span', { class: `badge ${{ review: 'blue', implement: 'green', adapt: 'purple' }[s.kind] || ''}` }, s.kind),
            h('span', { class: 'ellipsis grow', style: { fontWeight: active ? 600 : 400 } }, s.title),
            s.status === 'closed' ? h('span', { class: 'muted', style: { fontSize: '11px' } }, 'closed') : null),
          h('div', { class: 'muted', style: { fontSize: '11px' } }, `${ago(s.updated)} · ${s.rounds} round(s) · ${s.comments} comment(s)${s.open ? ` · ${s.open} open` : ''}${s.branch ? ' · ⎇ ' + s.branch : ''}`)));
      }
    };
    body.append(h('div', { class: 'pad col' },
      h('button', { class: 'btn adapt', onclick: guard(() => runAction('adapt')), title: 'Suggest steering improvements from recent sessions' }, icon('sparkles', 14), 'Adapt / improve steering'),
      h('input', { type: 'text', placeholder: 'Filter sessions…', value: this.q, oninput: (e) => { this.q = e.target.value; draw(); } })), results);
    this.el.append(body);
    draw();
  }
}

// ------------------------------------------------------------------ tab: session details

export class SessionView {
  constructor(id) {
    this.id = id;
    this.el = h('div', { class: 'doc' });
    this.open = new Set();
  }

  async refresh() {
    let s;
    try { s = await api(`/api/session?id=${encodeURIComponent(this.id)}`); }
    catch (e) { clear(this.el).append(h('div', { class: 'muted' }, e.message)); return; }
    this.s = s;
    const st = this.el.scrollTop;
    clear(this.el);
    const active = S.activeId === s.id;
    this.el.append(
      h('h2', null, s.title),
      h('div', { class: 'row wrap', style: { marginBottom: '10px' } },
        h('span', { class: 'badge blue' }, s.kind), h('span', { class: 'badge' }, s.status), active ? h('span', { class: 'badge green' }, 'active') : null,
        h('span', { class: 'grow' }),
        !active && s.kind !== 'adapt' ? h('button', { class: 'btn small primary', onclick: guard(() => setActive(s.id)) }, 'Make active') : null,
        s.kind === 'adapt' ? h('button', { class: 'btn small', onclick: guard(() => runAction('adapt')) }, 'Run new adapt') : null,
        h('button', { class: 'btn small', title: 'View and edit session.json directly (strip failed rounds, noise, …)', onclick: guard(() => this.editRaw()) }, icon('pencil', 13), 'Edit session file'),
        h('button', { class: 'btn small danger', onclick: guard(async () => {
          if (!await confirmDlg('Delete session', `Permanently delete session "${s.title}" and all its history files? This cannot be undone.`, { okLabel: 'Delete', danger: true })) return;
          await api('/api/session/delete', { id: s.id });
          app.closeTab(`session:${s.id}`);
          if (active) await setActive('');
        }) }, 'Delete')),
      h('table', { class: 'kv' },
        row('Session id', h('span', { class: 'mono' }, s.id)),
        row('Branch', s.branch), row('Base', s.base || '(default)'), row('Worktree', h('span', { class: 'mono' }, s.worktree || '')),
        row('Head at start', h('span', { class: 'mono' }, (s.head || '').slice(0, 12))),
        row('Created', fmtDate(s.created)), row('Updated', fmtDate(s.updated)),
        s.details ? row('Details', h('div', { style: { whiteSpace: 'pre-wrap' } }, s.details)) : null));

    if (s.kind === 'adapt') this.el.append(this.renderSuggestions(s));

    this.el.append(h('h3', null, `Rounds (${(s.rounds || []).length})`));
    if (!(s.rounds || []).length) this.el.append(h('div', { class: 'muted' }, 'No agent runs yet.'));
    for (const r of [...(s.rounds || [])].reverse()) this.el.append(this.renderRound(s, r));

    const comments = s.comments || [];
    this.el.append(h('h3', null, `Comments (${comments.length})`));
    if (!comments.length) this.el.append(h('div', { class: 'muted' }, 'No comments.'));
    const prev = S.session;
    // render with action buttons only when this is the active session
    for (const c of comments) this.el.append(active ? renderComment(c) : renderComment(c, {}));
    S.session = prev;

    const evs = s.events || [];
    this.el.append(h('h3', null, `Timeline (${evs.length} events)`));
    const tl = h('div', { class: 'timeline' });
    for (const e of [...evs].reverse()) {
      const { at, type, ...rest } = e;
      tl.append(h('div', { class: 'ev' }, h('span', { class: 'at' }, fmtDate(at)), h('b', null, type),
        h('span', { class: 'dim ellipsis', title: JSON.stringify(rest, null, 1) }, summarizeEvent(type, rest))));
    }
    this.el.append(tl);
    this.el.scrollTop = st;
  }

  renderRound(s, r) {
    const st = r.status === 'running' ? (r.termAlive ? ['running', 'yellow'] : ['not attached', '']) : r.exitCode === 0 ? ['exit 0', 'green'] : [`exit ${r.exitCode}`, 'red'];
    const out = h('div');
    const files = [['Prompt', r.promptFile, false], ['Command', r.commandFile, false], ['Response', r.responseFile, false], ['Terminal (clean)', r.logFile, true], ['Terminal (raw)', r.logFile, false]];
    const show = guard(async (label, name, clean) => {
      const key = `${r.n}:${label}`;
      if (this.open.has(key)) { this.open.delete(key); clear(out); return; }
      this.open.clear(); this.open.add(key);
      let content;
      try { content = (await api(`/api/session/file?${qs({ id: s.id, name, clean: clean ? 1 : 0 })}`)).content; }
      catch { content = '(not available)'; }
      clear(out).append(h('pre', { class: 'block' }, content || '(empty)'));
    });
    const resp = r.response || {};
    return h('div', { class: 'card' },
      h('div', { class: 'ch' }, h('b', null, `#${r.n} ${r.action}`), h('span', { class: `badge ${st[1]}` }, st[0]), r.edited ? h('span', { class: 'badge yellow' }, 'prompt edited') : null,
        h('span', { class: 'muted' }, `${fmtDate(r.started)}${r.ended ? ' → ' + fmtDate(r.ended) : ''}`), h('span', { class: 'grow' }),
        r.termAlive ? h('button', { class: 'btn small', onclick: () => app.terms.show(r.termId) }, 'Show terminal') : null,
        h('button', { class: 'btn small', onclick: guard(async () => { const x = await api('/api/run/import', { sessionId: s.id, round: r.n }); toast(x.imported ? 'Response imported' : 'No response file yet', x.imported ? 'ok' : 'warn'); }) }, 'Re-import response'),
        h('button', { class: 'iconbtn', title: 'Delete this round (e.g. a failed launch)', onclick: guard(async () => {
          if (!await confirmDlg('Delete round', `Delete round #${r.n} (${r.action})? Its prompt, command, terminal log and response files are removed, and so are agent findings from it that were never triaged. Later rounds no longer see it in their history. This cannot be undone.`, { danger: true, okLabel: 'Delete round' })) return;
          const x = await api('/api/session/round/delete', { id: s.id, n: r.n });
          toast(`Round #${r.n} deleted${x.findings ? ` (+${x.findings} untriaged finding${x.findings === 1 ? '' : 's'})` : ''}`, 'ok');
          await this.refresh();
        }) }, icon('trash'))),
      h('div', { class: 'muted mono', style: { fontSize: '12px', margin: '4px 0' } }, r.commandTemplate),
      (r.steering || []).length ? h('div', { class: 'hint' }, `${r.steering.length} steering rule(s) applied · ${(r.commentIds || []).length} comment(s) sent`) : h('div', { class: 'hint' }, `${(r.commentIds || []).length} comment(s) sent`),
      resp.summary || resp.text ? h('div', { style: { margin: '6px 0', whiteSpace: 'pre-wrap' } }, h('b', null, 'Agent: '), resp.summary || resp.text) : null,
      (resp.comments || []).length ? h('ul', null, resp.comments.map(c => h('li', null, h('span', { class: 'mono' }, `${c.file || ''}${c.line ? ':' + c.line : ''} `), c.text))) : null,
      h('div', { class: 'row wrap', style: { marginTop: '6px' } }, files.map(([l, n, c]) => h('button', { class: 'btn small', onclick: () => show(l, n, c) }, l))),
      out);
  }

  /** Popup JSON editor for session.json. */
  async editRaw() {
    const raw = await api(`/api/session/raw?${qs({ id: this.id })}`);
    const ta = h('textarea', { class: 'prompt mono session-raw', value: raw.text, spellcheck: 'false' });
    const msg = h('span', { class: 'hint grow' });
    const validate = () => {
      try { JSON.parse(ta.value); msg.textContent = 'Valid JSON'; msg.className = 'hint grow ok'; return true; }
      catch (e) { msg.textContent = e.message; msg.className = 'hint grow bad'; return false; }
    };
    ta.addEventListener('input', () => validate());
    validate();
    modal({
      title: h('span', null, 'Session file ', h('span', { class: 'mono muted', style: { fontWeight: 400, fontSize: '12px' } }, raw.path)),
      xwide: true,
      persistent: true,
      body: [
        h('div', { class: 'hint' }, 'The whole session as stored on disk: rounds (what was sent and run), comments with replies, details. Remove what you do not want the next rounds to see, e.g. a failed launch (or use the trash button on a round, which also deletes its files). "id" must stay the same; "rounds" and "comments" must stay arrays.'),
        ta,
        h('div', { class: 'row' }, msg,
          h('button', { class: 'btn small', onclick: () => { if (validate()) ta.value = JSON.stringify(JSON.parse(ta.value), null, 2); } }, 'Format')),
      ],
      buttons: [
        { label: 'Cancel', onClick: async () => ta.value === raw.text || await confirmDlg('Discard changes', 'Close the editor and discard your changes?', { danger: true, okLabel: 'Discard' }) ? undefined : false },
        { label: 'Save', busyLabel: 'Saving…', primary: true, onClick: async () => {
          if (!validate()) { toast('Fix the JSON first', 'warn'); return false; }
          await api('/api/session/raw', { id: this.id, text: ta.value });
          toast('Session file saved', 'ok');
          await this.refresh();
        } },
      ],
    });
    setTimeout(() => ta.focus(), 0);
  }

  renderSuggestions(s) {
    const sug = s.suggestions || [];
    const wrap = h('div');
    wrap.append(h('h3', null, `Suggested steering improvements (${sug.length})`));
    if (!sug.length) {
      wrap.append(h('div', { class: 'muted' }, 'Waiting for the agent to write its suggestions to the response file… (they appear here automatically)'));
      return wrap;
    }
    const checks = [];
    for (const x of sug) {
      const cb = h('input', { type: 'checkbox', checked: x.status !== 'applied' });
      const ta = h('textarea', { rows: 2, value: x.text, style: { width: '100%' } });
      checks.push({ x, cb, ta });
      wrap.append(h('div', { class: 'card suggestion' }, cb, h('div', { class: 'grow col' }, ta,
        h('div', { class: 'hint' }, `contexts: ${(x.contexts || []).join(', ') || 'all'}${x.replaces ? ` · replaces ${x.replaces}` : ''}${x.status === 'applied' ? ` · applied (${x.appliedScope})` : ''}`),
        x.reason ? h('div', { class: 'dim', style: { fontSize: '12px' } }, x.reason) : null)));
    }
    const scope = h('select', null, h('option', { value: 'project' }, 'Project steering (.agentdesk/settings.json)'), h('option', { value: 'user' }, 'User steering (~/.agentdesk/settings.json)'));
    wrap.append(h('div', { class: 'row' }, scope, h('button', { class: 'btn primary', onclick: guard(async () => {
      const picked = checks.filter(c => c.cb.checked).map(c => ({ ...c.x, text: c.ta.value }));
      if (!picked.length) return toast('Nothing selected', 'warn');
      const r = await api('/api/adapt/apply', { sessionId: s.id, scope: scope.value, suggestions: picked });
      toast(`Applied ${r.applied} steering change(s)`, 'ok');
    }) }, 'Apply selected')));
    return wrap;
  }
}

function row(k, v) { return h('tr', null, h('td', null, k), h('td', null, v)); }

function summarizeEvent(type, e) {
  switch (type) {
    case 'comment-added': return `${e.comment?.file || ''}:${e.comment?.line || ''} — ${e.comment?.text || ''}`;
    case 'comment-updated': return [e.status ? `${e.from} → ${e.status}` : '', e.text ? `text: ${e.text}` : '', e.reply ? `reply: ${e.reply}` : ''].filter(Boolean).join(' · ');
    case 'comment-deleted': return `${e.comment?.file || ''}:${e.comment?.line || ''} — ${e.comment?.text || ''}`;
    case 'round-started': return `#${e.round} ${e.action} · ${e.comments} comment(s) · ${e.command}`;
    case 'round-ended': return `#${e.round} exit ${e.exitCode}`;
    case 'response-imported': return `#${e.round} · ${e.items} item(s)`;
    case 'hook-started': return `${e.event}: ${e.hook}`;
    case 'hook-finished': return `${e.event}: ${e.hook} → exit ${e.exitCode}`;
    default: return JSON.stringify(e).slice(0, 200);
  }
}
