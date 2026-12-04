import { icon } from './icons.js';
// Shared helpers. No external libraries: DOM is built with h(), never innerHTML with data.

// Element.append(...) normally stringifies null/false/arrays; make it skip empties and flatten.
const nativeAppend = Element.prototype.append;
function flatNodes(list, out = []) {
  for (const x of list) {
    if (x === null || x === undefined || x === false) continue;
    if (Array.isArray(x)) flatNodes(x, out); else out.push(x);
  }
  return out;
}
Element.prototype.append = function (...nodes) { nativeAppend.apply(this, flatNodes(nodes)); };

/** Global registry that app.js fills with cross-module functions. */
export const app = {};

/** Shared reactive-ish state. */
export const S = {
  // the project this browser tab shows (/?p=<id>); one agentdesk server can have several open
  pid: new URLSearchParams(location.search).get('p') || '',
  projects: null,   // /api/projects
  state: null,      // /api/state
  settings: null,   // /api/settings
  git: null,        // /api/git/status
  session: null,    // active session (full)
};

export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else if (k === 'value') el.value = v;
      else if (k === 'checked') el.checked = !!v;
      else if (k === 'text') el.textContent = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else if (c instanceof Node) el.appendChild(c);
    else el.appendChild(document.createTextNode(String(c)));
  }
}

export function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); return el; }

export function qs(obj) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(obj || {})) if (v !== undefined && v !== null) p.set(k, v);
  return p.toString();
}

export async function api(path, body) {
  const headers = S.pid ? { 'X-AgentDesk-Project': S.pid } : {};
  const opts = body === undefined
    ? { method: 'GET', headers }
    : { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', 'X-AgentDesk': '1' }, body: JSON.stringify(body) };
  const r = await fetch(path, opts);
  let j;
  try { j = await r.json(); } catch { throw new Error(`HTTP ${r.status}`); }
  if (r.status === 410) { S.closedHome = j?.home || ''; if (app.projectClosed) app.projectClosed(); }
  if (!r.ok) throw new Error(j && j.error ? j.error : `HTTP ${r.status}`);
  return j;
}

export function toast(msg, kind = 'info', ms = 4500) {
  const t = h('div', { class: `toast ${kind}` }, msg instanceof Node ? msg : String(msg));
  document.getElementById('toasts').appendChild(t);
  const close = () => t.remove();
  t.addEventListener('click', close);
  if (ms) setTimeout(close, ms);
  return close;
}

export function errToast(e) { console.error(e); toast(e.message || String(e), 'error', 9000); }

/** Wrap an async handler so failures show a toast. */
export function guard(fn) {
  return async (...a) => { try { return await fn(...a); } catch (e) { errToast(e); } };
}

/**
 * Show a modal. buttons: [{label, primary, danger, onClick(close) -> false keeps it open}]
 * Returns {close, el}.
 */
/** Small rotating spinner. */
export function spinner(size = 14) {
  return h('span', { class: 'spin', style: { width: size + 'px', height: size + 'px' } });
}

export function modal({ title, body, buttons = [], wide = false, xwide = false, onClose, footLeft, persistent = false }) {
  const root = document.getElementById('modal-root');
  let closed = false;
  let busy = false;
  const close = () => { if (closed) return; closed = true; back.remove(); document.removeEventListener('keydown', onKey, true); onClose && onClose(); };
  const btnEls = buttons.map(b => {
    const el = h('button', {
      class: `btn ${b.primary ? 'primary' : ''} ${b.danger ? 'danger' : ''}`,
      disabled: !!b.disabled,
      onclick: async () => {
        if (busy) return;
        if (!b.onClick) return close();
        // while an async action runs: spinner on the button, all buttons disabled (no double launch)
        busy = true;
        const label = [...el.childNodes];
        const was = btnEls.map(x => x.disabled);
        const t = setTimeout(() => { if (!closed) { el.classList.add('busy'); el.replaceChildren(spinner(13), b.busyLabel || b.label); } }, 120);
        btnEls.forEach(x => { x.disabled = true; });
        try { const r = await b.onClick(close); if (r !== false) close(); } catch (e) { errToast(e); }
        finally {
          clearTimeout(t);
          busy = false;
          if (!closed) { el.classList.remove('busy'); el.replaceChildren(...label); btnEls.forEach((x, i) => { x.disabled = was[i]; }); }
        }
      },
    }, b.label);
    return el;
  });
  const foot = h('div', { class: 'modal-foot' }, footLeft ? [footLeft, h('div', { class: 'grow' })] : null, btnEls);
  const m = h('div', { class: `modal ${wide ? 'wide' : ''} ${xwide ? 'xwide' : ''}` },
    h('div', { class: 'modal-head' }, title),
    h('div', { class: 'modal-body' }, body),
    buttons.length ? foot : null);
  // persistent: editors that would lose work close only via their buttons (no backdrop click / Esc)
  const back = h('div', { class: 'backdrop', onmousedown: (e) => { if (e.target === back && !persistent) close(); } }, m);
  const onKey = (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); if (!busy && !persistent) close(); }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      const p = buttons.find(b => b.primary);
      if (p) { e.preventDefault(); foot.querySelector('.btn.primary')?.click(); }
    }
  };
  document.addEventListener('keydown', onKey, true);
  root.appendChild(back);
  setTimeout(() => { const f = m.querySelector('[autofocus]') || m.querySelector('textarea, input, select'); f && f.focus(); }, 0);
  return { close, el: m, buttons: btnEls, body: m.querySelector('.modal-body') };
}

export function confirmDlg(title, message, { okLabel = 'OK', danger = false, cancelLabel = 'Cancel' } = {}) {
  return new Promise(res => {
    let done = false;
    modal({
      title,
      body: h('div', { style: { whiteSpace: 'pre-wrap' } }, message),
      buttons: [
        { label: cancelLabel, onClick: () => { done = true; res(false); } },
        { label: okLabel, primary: !danger, danger, onClick: () => { done = true; res(true); } },
      ],
      onClose: () => { if (!done) res(false); },
    });
  });
}

export function promptDlg(title, label, value = '', { multiline = false, placeholder = '', okLabel = 'OK', hint } = {}) {
  return new Promise(res => {
    const inp = multiline
      ? h('textarea', { rows: 8, value, placeholder, autofocus: true, onkeydown: (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); ok(); } } })
      : h('input', { type: 'text', value, placeholder, autofocus: true, onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); ok(); } } });
    let done = false;
    const ok = () => { done = true; res(inp.value); m.close(); };
    const m = modal({
      title,
      body: [label ? h('label', { class: 'field' }, h('span', null, label), inp) : inp, hint ? h('div', { class: 'hint' }, hint) : null],
      buttons: [{ label: 'Cancel' }, { label: okLabel, primary: true, onClick: () => { ok(); } }],
      onClose: () => { if (!done) res(null); },
    });
    if (!multiline) setTimeout(() => inp.select(), 0);
  });
}

export function ctxMenu(x, y, items) {
  document.querySelectorAll('.ctxmenu').forEach(e => e.remove());
  const m = h('div', { class: 'ctxmenu' }, items.filter(Boolean).map(it => it === '-' ? h('div', { class: 'sep' }) :
    h('div', { class: `mi ${it.danger ? 'danger' : ''}`, onclick: () => { m.remove(); guard(it.action)(); } }, it.label)));
  document.body.appendChild(m);
  const r = m.getBoundingClientRect();
  m.style.left = Math.min(x, innerWidth - r.width - 4) + 'px';
  m.style.top = Math.min(y, innerHeight - r.height - 4) + 'px';
  const off = (e) => { if (!m.contains(e.target)) { m.remove(); document.removeEventListener('mousedown', off, true); } };
  setTimeout(() => document.addEventListener('mousedown', off, true), 0);
}

export function b64ToBytes(s) {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function debounce(fn, ms) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

export function ago(iso) {
  if (!iso) return '';
  const d = (Date.now() - new Date(iso).getTime()) / 1000;
  if (d < 60) return 'just now';
  if (d < 3600) return `${Math.floor(d / 60)}m ago`;
  if (d < 86400) return `${Math.floor(d / 3600)}h ago`;
  if (d < 86400 * 30) return `${Math.floor(d / 86400)}d ago`;
  return new Date(iso).toLocaleDateString();
}

export function fmtDate(iso) { return iso ? new Date(iso).toLocaleString() : ''; }

export function basename(p) { return p.split('/').pop(); }
export function dirname(p) { const i = p.lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i); }

export function section(title, content, { actions = [], collapsed = false, key } = {}) {
  const storeKey = key ? `sec:${key}` : null;
  let isCollapsed = collapsed;
  try { if (storeKey && localStorage.getItem(storeKey) !== null) isCollapsed = localStorage.getItem(storeKey) === '1'; } catch {}
  const sec = h('div', { class: `section ${isCollapsed ? 'collapsed' : ''}` });
  const head = h('div', { class: 'section-title', onclick: () => {
    sec.classList.toggle('collapsed');
    try { storeKey && localStorage.setItem(storeKey, sec.classList.contains('collapsed') ? '1' : '0'); } catch {}
  } }, h('span', { class: 'chev' }, icon('chevronDown', 14)), h('span', { class: 'grow' }, title),
  h('span', { class: 'acts', onclick: (e) => e.stopPropagation() }, actions));
  sec.append(head, h('div', { class: 'section-content' }, content));
  return sec;
}

export function lsGet(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } }
export function lsSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} }

export const statusLabel = {
  open: ['open', 'blue'], pending: ['needs triage', 'purple'], accepted: ['accepted', 'green'],
  rejected: ['rejected', 'red'], resolved: ['resolved', ''],
};
