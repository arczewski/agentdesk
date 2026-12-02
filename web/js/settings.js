// Settings editor: user (~/.agentdesk/settings.json) and project (.agentdesk/settings.json) scopes.

import { icon } from './icons.js';
import { h, api, S, app, toast, guard, clear, confirmDlg, modal } from './util.js';
import { ACTIONS, comboFromEvent, pretty } from './keys.js';

const CONTEXTS = ['review', 'fix', 'implement', 'adapt'];
const THEMES = [['dark', 'Dark (default)'], ['blue', 'Blue'], ['purple', 'Dark purple'], ['light', 'Light'], ['wireframe', 'Wireframe'], ['terminal', 'Terminal (green phosphor)']];
const FORGES = [['off', 'Off'], ['glab', 'GitLab (glab CLI)'], ['forgejo', 'Forgejo (REST API)']];
const HOOK_EVENTS = ['pre-review', 'post-review', 'pre-fix', 'post-fix', 'pre-implement', 'post-implement', 'pre-adapt',
  'pre-commit', 'post-commit', 'pre-push', 'post-push', 'pre-merge', 'pre-rebase'];

const VARS_HELP = [
  ['$PROMPT', 'Full prompt: action template + comments + history + steering (shell-quoted for you in commands)'],
  ['$PROMPT_FILE', 'Path of a file containing $PROMPT (use it for agents that read prompts from files / very long prompts)'],
  ['$RESPONSE_FILE', 'Where the agent should write its JSON response (summary, comments, suggestions)'],
  ['$<NAME>_PROMPT', 'A named prompt from the Steering & prompts panel, e.g. $SECURITY_PROMPT (commands, hooks, other prompts)'],
  ['$REVIEW_PROMPT $FIX_PROMPT $IMPLEMENT_PROMPT $ADAPT_PROMPT', 'The built-in templates (without steering); $PROMPT is the current action\'s template + steering'],
  ['$COMMENTS / $HISTORY / $DETAILS', 'Prompt templates only: review comments, previous rounds, implementation details'],
  ['$SESSIONS / $CURRENT_STEERING', 'Adapt prompt only: recent session summaries and the current steering list'],
  ['$PROJECT_DIR $BRANCH $BASE $SESSION_ID $SESSION_DIR $CONTEXT', 'Context values; also exported as AD_* env vars'],
  ['$COMMIT_MESSAGE $PUSH_MODE $MERGE_REF $ONTO', 'Available in the matching hooks'],
];

// ------------------------------------------------------------------ project settings approval

let trustDlgOpen = false;

/**
 * .agentdesk/settings.json comes with the repository and can make agentdesk run commands as the user.
 * The server ignores it until the user approved this exact content; this shows it and asks.
 * `force`: open even if the user dismissed it in this browser session (status bar / settings button).
 */
export async function reviewProjectSettings(force = false) {
  let t;
  try { t = await api('/api/project/trust'); } catch { return; }
  const was = S.projectTrust;
  S.projectTrust = t;
  if (!was || was.trusted !== t.trusted || was.hash !== t.hash) app.updateStatusbar && app.updateStatusbar();
  if (t.trusted) { if (force) toast(t.exists ? 'Project settings are approved' : 'This project has no settings file', 'ok'); return; }
  const dismissKey = 'trustDismissed:' + t.hash;
  if (!force) { try { if (sessionStorage.getItem(dismissKey)) return; } catch {} }
  if (trustDlgOpen) return;
  trustDlgOpen = true;
  const cmds = t.commands || [];
  modal({
    title: t.changed ? 'Project settings changed. Approve again?' : 'Approve this project\'s settings?',
    wide: true,
    onClose: () => { trustDlgOpen = false; },
    body: [
      h('div', { class: 'trust-intro' },
        h('p', null, h('span', { class: 'mono' }, '.agentdesk/settings.json'), ' comes with this project. It can make agentdesk ',
          h('b', null, 'run commands as you'), ' (agent command, hooks, shells, browser command) and add text to every agent prompt.'),
        h('p', null, t.changed
          ? 'It changed since you approved it (for example after a pull or a branch switch), so it is ignored until you approve the new content.'
          : 'It is ignored until you approve it. Approval covers exactly this content; any later change asks again.')),
      t.parseError ? h('div', { class: 'warn' }, `The file is not valid JSON (${t.parseError}); approving it has no effect until it is fixed.`) : null,
      h('div', { class: 'trust-h' }, cmds.length ? `Commands it sets (${cmds.length})` : 'Commands it sets'),
      cmds.length
        ? h('table', { class: 'kv trust-cmds' }, cmds.map(c => h('tr', null, h('td', null, c.key), h('td', { class: 'mono' }, c.value))))
        : h('div', { class: 'muted', style: { fontSize: '12.5px' } }, 'None: no agent command, hooks, shell or browser command. It only sets prompts, steering or options.'),
      h('div', { class: 'trust-h' }, 'Full file ', h('span', { class: 'muted mono', style: { fontWeight: 400 } }, t.path)),
      h('pre', { class: 'trust-file' }, t.text),
    ],
    buttons: [
      { label: 'Keep ignoring', onClick: () => { try { sessionStorage.setItem(dismissKey, '1'); } catch {} } },
      { label: 'Approve and use', busyLabel: 'Approving…', primary: true, onClick: async () => {
        S.projectTrust = await api('/api/project/trust', { trust: true, hash: t.hash });
        toast('Project settings approved', 'ok');
        app.updateStatusbar && app.updateStatusbar();
      } },
    ],
  });
}

function clone(v) { return JSON.parse(JSON.stringify(v ?? {})); }

export class SettingsView {
  constructor() {
    this.scope = 'project';
    this.el = h('div', { class: 'settings' });
  }

  async refresh() {
    this.data = await api('/api/settings');
    S.settings = this.data;
    app.applyTheme && app.applyTheme(this.data.merged.theme); // drop an unsaved preview
    this.cur = clone(this.data[this.scope]);
    this.render();
  }

  other() { return this.scope === 'user' ? this.data.project : this.data.user; }

  get(path) { let o = this.cur; for (const k of path) { if (o == null) return undefined; o = o[k]; } return o; }
  set(path, v) {
    let o = this.cur;
    for (const k of path.slice(0, -1)) { if (typeof o[k] !== 'object' || o[k] === null) o[k] = {}; o = o[k]; }
    if (v === undefined) delete o[path[path.length - 1]]; else o[path[path.length - 1]] = v;
    this.dirty = true;
  }
  eff(path) { let o = this.data.merged; for (const k of path) { if (o == null) return undefined; o = o[k]; } return o; }

  text(path, { big = false, multiline = false, number = false, json = false, ph } = {}) {
    const raw = this.get(path);
    const effective = this.eff(path);
    const placeholder = ph ?? (effective === undefined || effective === '' ? '' : (json ? JSON.stringify(effective) : String(effective)));
    const value = raw === undefined ? '' : (json ? JSON.stringify(raw) : String(raw));
    const onInput = (e) => {
      const v = e.target.value;
      if (v.trim() === '') return this.set(path, undefined);
      if (number) return this.set(path, Number(v));
      if (json) { try { this.set(path, JSON.parse(v)); e.target.style.borderColor = ''; } catch { e.target.style.borderColor = 'var(--red)'; } return; }
      this.set(path, v);
    };
    if (multiline || big) return h('textarea', { class: big ? 'big' : '', value, placeholder, spellcheck: 'false', oninput: onInput });
    return h('input', { type: number ? 'number' : 'text', value, placeholder, oninput: onInput });
  }

  list(key) { if (!Array.isArray(this.cur[key])) this.cur[key] = []; return this.cur[key]; }

  /** Tri-state boolean: inherit / on / off. */
  /** Select from fixed options; '' = inherit. `onPick` previews the choice. */
  choice(path, options, onPick) {
    const raw = this.get(path);
    const eff = this.eff(path);
    const label = (v) => (options.find(o => o[0] === v) || [v, v])[1];
    return h('select', { onchange: (e) => { const v = e.target.value; this.set(path, v === '' ? undefined : v); onPick && onPick(v); } },
      h('option', { value: '', selected: raw === undefined }, `inherit (${label(eff)})`),
      options.map(([v, l]) => h('option', { value: v, selected: raw === v }, l)));
  }

  bool(path) {
    const raw = this.get(path);
    const eff = this.eff(path);
    return h('select', { onchange: (e) => this.set(path, e.target.value === '' ? undefined : e.target.value === 'on') },
      h('option', { value: '', selected: raw === undefined }, `inherit (${eff === false ? 'off' : 'on'})`),
      h('option', { value: 'on', selected: raw === true }, 'on'),
      h('option', { value: 'off', selected: raw === false }, 'off'));
  }

  /** Shortcut field with a "Record" button (press keys while recording to append a combo). */
  shortcut(action) {
    const path = ['shortcuts', action];
    const input = this.text(path, { ph: this.eff(path) || 'none' });
    input.classList.add('shortcut-input');
    const shown = h('span', { class: 'kbd', style: { whiteSpace: 'nowrap' } }, pretty(this.get(path) ?? this.eff(path)) || '—');
    let recording = false;
    const btn = h('button', { class: 'btn small' }, 'Record');
    const stop = () => { recording = false; btn.textContent = 'Record'; btn.classList.remove('primary'); input.removeEventListener('keydown', onKey, true); };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); stop(); return; }
      const c = comboFromEvent(e);
      if (!c) return;
      e.preventDefault(); e.stopPropagation();
      const prev = recording === 'first' ? '' : input.value.trim();
      input.value = prev ? `${prev} ${c}` : c;
      recording = 'more';
      this.set(path, input.value);
      shown.textContent = pretty(input.value);
    };
    btn.addEventListener('click', () => {
      if (recording) return stop();
      recording = 'first';
      btn.textContent = 'Stop';
      btn.classList.add('primary');
      input.focus();
      input.addEventListener('keydown', onKey, true);
    });
    input.addEventListener('blur', () => setTimeout(() => { if (document.activeElement !== input && document.activeElement !== btn) stop(); }, 0));
    input.addEventListener('input', () => { shown.textContent = pretty(input.value || this.eff(path)) || '—'; });
    return h('div', { class: 'row' }, input, btn, shown);
  }

  render() {
    const d = this.data;
    clear(this.el);
    const path = this.scope === 'user' ? d.userPath : d.projectPath;
    this.el.append(
      h('div', { class: 'row wrap' },
        h('div', { class: 'scope' },
          h('button', { class: this.scope === 'user' ? 'on' : '', onclick: () => this.switchScope('user') }, 'User'),
          h('button', { class: this.scope === 'project' ? 'on' : '', onclick: () => this.switchScope('project') }, 'Project')),
        h('span', { class: 'mono muted', style: { fontSize: '12px' } }, path)),
      h('div', { class: 'hint', style: { marginTop: '6px' } }, this.scope === 'project'
        ? 'Project settings override user settings. Empty fields inherit (placeholder shows the effective value). Steering and hooks from both scopes are combined; named prompts override by name.'
        : 'User settings apply to every project unless the project overrides them.'),
      this.scope === 'project' && d.projectTrusted === false
        ? h('div', { class: 'banner yellow', style: { marginTop: '8px' } }, icon('alert', 15),
          h('span', { class: 'grow' }, 'This project\'s settings file is not approved, so it is ignored and cannot be edited here. Review it to approve it.'),
          h('button', { class: 'btn small', onclick: () => reviewProjectSettings(true) }, 'Review file…'))
        : null,
      this.scope === 'project' && d.projectTrusted !== false && S.projectTrust?.exists
        ? h('div', { class: 'row', style: { marginTop: '6px' } }, h('button', { class: 'btn small ghost', title: 'Forget the approval: the file is ignored until you approve it again', onclick: guard(async () => {
          if (!await confirmDlg('Revoke approval', 'Ignore this project\'s settings file until you approve it again?', { okLabel: 'Revoke' })) return;
          await api('/api/project/trust', { trust: false });
          await this.refresh();
          reviewProjectSettings();
        }) }, 'Revoke project settings approval'))
        : null);

    // ---- commands
    this.el.append(h('h3', null, 'Agent commands'),
      h('div', { class: 'hint' }, 'Commands run in your shell inside an embedded terminal, so you can keep talking to the agent. Variables are substituted and shell-quoted automatically — write e.g. ', h('span', { class: 'mono' }, 'kiro-cli chat $PROMPT'), ' or ', h('span', { class: 'mono' }, 'claude $PROMPT'), '.'),
      h('div', { class: 'grid' },
        h('label', null, 'Default agent command'), this.text(['agentCommand']),
        h('label', null, 'Agent terminal command'), h('div', null, this.text(['agentTerminalCommand'], { ph: '(default agent command without $PROMPT)' }), h('div', { class: 'hint' }, 'Used by the +A button in the terminal panel to start an interactive agent in the current folder, e.g. kiro-cli chat. $PROMPT here receives only the steering rules.')),
        ...CONTEXTS.flatMap(c => [h('label', null, `${c} command`), this.text(['commands', c], { ph: '(uses default agent command)' })]),
        h('label', null, 'Shell for commands'), h('div', null, this.text(['shell'], { json: true }), h('div', { class: 'hint' }, 'JSON array; the command is appended as the last argument. PowerShell -Command is converted to -EncodedCommand automatically.')),
        h('label', null, 'Interactive terminal shell'), this.text(['interactiveShell'], { json: true })));

    const vh = h('table', { class: 'kv' }, VARS_HELP.map(([k, v]) => h('tr', null, h('td', { class: 'mono' }, k), h('td', null, v))));
    this.el.append(h('details', { style: { marginTop: '8px' } }, h('summary', { class: 'dim', style: { cursor: 'pointer' } }, 'Available variables'), vh));

    // ---- steering & prompts live in the left side panel
    this.el.append(h('h3', null, 'Steering & prompts'),
      h('div', { class: 'row' }, h('span', { class: 'hint' }, 'Steering rules and named prompts (including the review / fix / implement / adapt templates) are edited in the side panel (compass icon in the left bar).'),
        h('button', { class: 'btn small', onclick: () => app.showView('steering') }, 'Open steering & prompts')));

    // ---- hooks
    this.el.append(h('h3', null, `Hooks (${this.scope})`), h('div', { class: 'hint' }, 'Shell commands run in an embedded terminal at these events. Give a hook a prompt to make $PROMPT available (e.g. command "claude $PROMPT"). Blocking pre-* hooks must exit 0 for the action to continue.'));
    const hk = this.list('hooks');
    hk.forEach((x, i) => {
      this.el.append(h('div', { class: 'item' },
        h('div', { class: 'row wrap' },
          h('input', { type: 'text', placeholder: 'name', value: x.name || '', style: { width: '200px' }, oninput: (e) => { x.name = e.target.value; this.dirty = true; } }),
          h('select', { onchange: (e) => { x.event = e.target.value; this.dirty = true; } }, HOOK_EVENTS.map(ev => h('option', { value: ev, selected: ev === x.event }, ev))),
          h('label', { class: 'chk' }, h('input', { type: 'checkbox', checked: x.blocking !== false, onchange: (e) => { x.blocking = e.target.checked; this.dirty = true; } }), 'blocking (wait, must succeed)'),
          h('label', { class: 'chk' }, h('input', { type: 'checkbox', checked: x.enabled !== false, onchange: (e) => { x.enabled = e.target.checked; this.dirty = true; } }), 'enabled'),
          h('span', { class: 'grow' }),
          x.id ? h('button', { class: 'btn small', title: 'Run this hook now (saved version)', onclick: guard(async () => {
            const { cols, rows } = app.terms.size();
            const info = await api('/api/hook/run', { hookId: x.id, event: x.event || 'manual', vars: {}, sessionId: S.activeId || '', cols, rows });
            await app.terms.add(info, true);
          }) }, 'Test run') : null,
          h('button', { class: 'btn small danger', onclick: () => { hk.splice(i, 1); this.dirty = true; this.render(); } }, 'Remove')),
        h('input', { type: 'text', placeholder: 'command, e.g. npm test   or   kiro-cli chat $PROMPT', value: x.command || '', oninput: (e) => { x.command = e.target.value; this.dirty = true; } }),
        h('textarea', { rows: 3, placeholder: 'optional prompt → $PROMPT (steering is appended)', value: x.prompt || '', oninput: (e) => { x.prompt = e.target.value; this.dirty = true; } })));
    });
    this.el.append(h('button', { class: 'btn', onclick: () => { hk.push({ name: '', event: 'pre-commit', command: '', prompt: '', blocking: true, enabled: true }); this.dirty = true; this.render(); } }, icon('plus', 14), 'Add hook'));

    // ---- appearance
    this.el.append(h('h3', null, 'Appearance'), h('div', { class: 'grid' },
      h('label', null, 'Theme'), h('div', null, this.choice(['theme'], THEMES, (v) => app.applyTheme(v || this.eff(['theme']))),
        h('div', { class: 'hint' }, 'Previewed immediately; Save keeps it. Usually set in the User scope so it applies to every project.'))));

    // ---- editor
    this.el.append(h('h3', null, 'Editor'), h('div', { class: 'grid' },
      h('label', null, 'Vim keys'), h('div', null, this.bool(['vimMode']), h('div', { class: 'hint' }, 'Files open in INSERT mode. Esc → NORMAL: dd delete line, yy / y$ yank, D, x, p / P paste, u undo, i a A I o O insert, V select lines (↑/↓ or j/k extend, then d or y).')),
      h('label', null, 'Syntax colours'), h('div', null, this.bool(['syntaxHighlight']), h('div', { class: 'hint' }, 'TS/JS, C#, CSS/SCSS/LESS, HTML (with embedded script/style) and JSON; brackets are coloured by nesting depth.')),
      h('label', null, 'Font size'), this.text(['editorFontSize'], { number: true })));

    // ---- shortcuts
    this.el.append(h('h3', null, 'Keyboard shortcuts'),
      h('div', { class: 'hint', style: { marginBottom: '8px' } }, 'Combos like Mod+P, Ctrl+, or Alt+Shift+W ("Mod" = ⌘ on macOS, Ctrl elsewhere). Several combos per action: separate with spaces. "none" disables. Use Record and press the keys.'),
      h('div', { class: 'grid' }, Object.entries(ACTIONS).flatMap(([a, label]) => [h('label', null, label), this.shortcut(a)])));

    // ---- merge requests
    this.el.append(h('h3', null, 'Merge requests'), h('div', { class: 'grid' },
      h('label', null, 'Git host'), h('div', null, this.choice(['forgeCli'], FORGES),
        h('div', { class: 'hint' }, 'Link a review session to a merge request and post comments to it. Set it in the User scope for every project, or per project. ',
          'GitLab uses the glab CLI and its login (glab auth login). Forgejo uses its REST API with FORGEJO_TOKEN (or BERG_TOKEN) from the environment, else the HTTPS credentials git has stored for the host. ',
          '(berg is archived and cannot post comments non-interactively.)')),
      h('label', null, 'Remote'), h('div', null, this.text(['forgeRemote'], { ph: 'origin (else the first remote)' }),
        h('div', { class: 'hint' }, 'The host and project are read from this git remote of the review folder.'))));

    // ---- general
    this.el.append(h('h3', null, 'General'), h('div', { class: 'grid' },
      h('label', null, 'Delete sessions after (days)'), h('div', null, this.text(['retentionDays'], { number: true }), h('div', { class: 'hint' }, '0 keeps history forever. Cleanup runs at start-up and every 6 hours.')),
      h('label', null, 'History budget (chars)'), h('div', null, this.text(['historyMaxChars'], { number: true }), h('div', { class: 'hint' }, 'Max size of the previous-rounds section in re-review prompts.')),
      h('label', null, 'Adapt: sessions analysed'), this.text(['adaptSessionCount'], { number: true }),
      h('label', null, 'Default base branch'), this.text(['baseBranch'], { ph: 'auto (origin/HEAD, main, master)' }),
      h('label', null, 'Browser command'), h('div', null, this.text(['browserCommand'], { ph: 'system default' }), h('div', { class: 'hint' }, 'Optional, e.g. chrome --app=$URL for a window without browser chrome. Applies at next start.'))));

    // ---- raw json
    const raw = h('textarea', { class: 'big', value: JSON.stringify(this.cur, null, 2), spellcheck: 'false' });
    this.el.append(h('details', { style: { marginTop: '20px' } }, h('summary', { class: 'dim', style: { cursor: 'pointer' } }, 'Raw JSON for this scope'),
      raw, h('button', { class: 'btn small', onclick: guard(async () => { this.cur = JSON.parse(raw.value); this.dirty = true; await this.save(true); }) }, 'Save raw JSON')));

    this.el.append(h('div', { class: 'savebar' },
      h('button', { class: 'btn primary', onclick: guard(() => this.save()) }, `Save ${this.scope} settings`),
      h('button', { class: 'btn', onclick: guard(async () => { if (!this.dirty || await confirmDlg('Discard', 'Discard unsaved changes?', { danger: true, okLabel: 'Discard' })) { this.dirty = false; await this.refresh(); } }) }, 'Revert'),
      h('span', { class: 'hint' }, 'Settings are plain JSON files — easy to review and commit.')));
  }

  async switchScope(s) {
    if (s === this.scope) return;
    if (this.dirty && !await confirmDlg('Unsaved changes', 'Discard unsaved changes in this scope?', { danger: true, okLabel: 'Discard' })) return;
    this.scope = s;
    this.dirty = false;
    this.cur = clone(this.data[s]);
    this.render();
  }

  async save(raw = false) {
    if (Array.isArray(this.cur.hooks)) this.cur.hooks = this.cur.hooks.filter(x => (x.command || '').trim() || (x.name || '').trim());
    if (!raw) {
      // steering & prompts are owned by the side panel: keep what is on disk
      const fresh = (await api('/api/settings'))[this.scope] || {};
      for (const k of ['steering', 'prompts', 'skills']) { if (fresh[k] === undefined) delete this.cur[k]; else this.cur[k] = fresh[k]; }
    }
    this.data = await api('/api/settings/save', { scope: this.scope, settings: this.cur });
    S.settings = this.data;
    this.cur = clone(this.data[this.scope]);
    this.dirty = false;
    toast('Settings saved', 'ok', 2000);
    app.applyUiSettings && app.applyUiSettings();
    this.render();
  }
}
