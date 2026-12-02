// Left side panel: steering rules and named prompts for the user or project scope.

import { icon } from './icons.js';
import { h, api, S, toast, guard, clear, confirmDlg, modal, lsGet, lsSet } from './util.js';

const CONTEXTS = ['review', 'fix', 'implement', 'adapt'];
const clone = (v) => JSON.parse(JSON.stringify(v ?? []));
const BUILTIN = { review: 'Review / Re-review', fix: 'Fix', implement: 'Implement', adapt: 'Adapt' };
const sanitize = (n) => (n || '').trim().replace(/[-. ]/g, '_').replace(/[^A-Za-z0-9_]/g, '');
const varOf = (n) => `$${sanitize(n).toUpperCase() || 'NAME'}_PROMPT`;

export class SteeringPanel {
  constructor() {
    this.scope = lsGet('steeringScope', 'project');
    this.dirty = false;
    this.el = h('div', { class: 'col', style: { height: '100%', gap: '0' } });
  }

  async load() {
    this.data = await api('/api/settings');
    S.settings = this.data;
    const cur = this.data[this.scope] || {};
    this.steering = clone(cur.steering);
    this.prompts = clone(cur.prompts);
    this.dirty = false;
  }

  /** Reload from disk unless there are unsaved edits, then redraw. */
  async render(reload = true) {
    if (reload && !this.dirty) await this.load();
    this.draw();
  }

  setDirty() {
    if (this.dirty) return;
    this.dirty = true;
    this.saveBtn.disabled = false;
    this.revertBtn.disabled = false;
    this.status.textContent = 'Unsaved changes';
  }

  async switchScope(s) {
    if (s === this.scope) return;
    if (this.dirty && !await confirmDlg('Unsaved changes', `Discard unsaved ${this.scope} steering/prompts changes?`, { danger: true, okLabel: 'Discard' })) return;
    this.scope = s;
    lsSet('steeringScope', s);
    this.dirty = false;
    await this.render();
  }

  draw() {
    const st = this.el.querySelector('.side-body')?.scrollTop || 0;
    clear(this.el);
    const other = this.scope === 'user' ? 'project' : 'user';
    const otherData = this.data[other] || {};
    const path = this.scope === 'user' ? this.data.userPath : this.data.projectPath;

    this.el.append(h('div', { class: 'side-head' }, h('span', { class: 'grow' }, 'Steering & prompts'),
      h('button', { class: 'iconbtn', title: 'Reload from disk', onclick: guard(async () => {
        if (this.dirty && !await confirmDlg('Reload', 'Discard unsaved changes and reload?', { danger: true, okLabel: 'Discard' })) return;
        this.dirty = false;
        await this.render();
      }) }, icon('refresh'))));

    this.el.append(h('div', { class: 'pad col', style: { paddingTop: '0', gap: '4px' } },
      h('div', { class: 'seg' },
        h('button', { class: this.scope === 'project' ? 'on' : '', onclick: guard(() => this.switchScope('project')) }, 'Project'),
        h('button', { class: this.scope === 'user' ? 'on' : '', onclick: guard(() => this.switchScope('user')) }, 'User')),
      h('div', { class: 'mono muted ellipsis', style: { fontSize: '11px' }, title: path }, path)));

    const body = h('div', { class: 'side-body' });

    // ---- steering
    const sList = h('div');
    sList.append(h('div', { class: 'hint', style: { padding: '0 10px' } }, 'Appended to every $PROMPT. No context selected = applies everywhere (including hooks).'));
    this.steering.forEach((s, i) => sList.append(this.steeringItem(s, i)));
    if (!this.steering.length) sList.append(h('div', { class: 'pad muted' }, `No ${this.scope} steering rules yet.`));
    sList.append(h('div', { class: 'pad', style: { paddingTop: '2px' } }, h('button', { class: 'btn small', onclick: () => {
      this.steering.push({ text: '', contexts: [], enabled: true });
      this.setDirty(); this.draw();
      const tas = this.el.querySelectorAll('.sitem textarea');
      tas[this.steering.length - 1]?.focus();
    } }, icon('plus', 14), 'Add rule')));
    const inh = otherData.steering || [];
    if (inh.length) {
      sList.append(h('div', { class: 'hint', style: { padding: '4px 10px 0' } }, `Also active from ${other} scope (read-only here):`),
        inh.map(s => h('div', { class: `sitem inherited ${s.enabled === false ? 'off' : ''}` },
          h('div', { style: { whiteSpace: 'pre-wrap', fontSize: '12.5px' } }, s.text),
          (s.contexts || []).length ? h('div', { class: 'row wrap' }, s.contexts.map(c => h('span', { class: 'chip on' }, c))) : null)));
    }
    body.append(sectionEl(`Steering (${this.steering.length})`, sList));

    // ---- prompts
    const kList = h('div');
    kList.append(h('div', { class: 'hint', style: { padding: '0 10px' } }, 'Named prompts. Insert one with $<NAME>_PROMPT in commands, hooks or other prompts. review / fix / implement / adapt are the templates used by those buttons.'));
    this.prompts.forEach((p, i) => kList.append(this.promptItem(p, i)));
    if (!this.prompts.length) kList.append(h('div', { class: 'pad muted' }, `No ${this.scope} prompts yet.`));
    kList.append(h('div', { class: 'pad', style: { paddingTop: '2px' } }, h('button', { class: 'btn small', onclick: () => this.promptDialog({ mode: 'new' }) }, icon('plus', 14), 'Add prompt')));
    // effective prompts defined elsewhere (built-in defaults or the other scope)
    const own = new Set(this.prompts.map(p => sanitize(p.name).toLowerCase()));
    const inherited = [];
    const seen = new Set();
    for (const [list, scope] of [[otherData.prompts || [], other], [(this.data.defaults || {}).prompts || [], 'default']]) {
      for (const p of list) {
        const k = sanitize(p.name).toLowerCase();
        if (!k || own.has(k) || seen.has(k)) continue;
        seen.add(k);
        inherited.push({ ...p, scope });
      }
    }
    if (inherited.length) {
      kList.append(h('div', { class: 'hint', style: { padding: '4px 10px 0' } }, `Inherited (customize to override in ${this.scope} scope):`),
        inherited.map(p => h('div', { class: 'sitem inherited' },
          h('span', { class: 'mono ellipsis', title: p.description || '' }, varOf(p.name)),
          h('div', { class: 'row wrap' },
          h('span', { class: 'badge' }, p.scope),
          BUILTIN[p.name] ? h('span', { class: 'badge blue', title: `Template for ${BUILTIN[p.name]}` }, BUILTIN[p.name]) : null,
          h('span', { class: 'grow' }),
          h('button', { class: 'btn small', title: `Edit a copy in ${this.scope} scope`, onclick: () => this.promptDialog({ mode: 'customize', p }) }, 'Customize')))));
    }
    body.append(sectionEl(`Prompts (${this.prompts.length})`, kList));
    this.el.append(body);

    // ---- save bar
    this.status = h('span', { class: 'hint grow' }, this.dirty ? 'Unsaved changes' : 'Saved');
    this.saveBtn = h('button', { class: 'btn small primary', disabled: !this.dirty, onclick: guard(() => this.save()) }, 'Save');
    this.revertBtn = h('button', { class: 'btn small', disabled: !this.dirty, onclick: guard(async () => {
      if (!await confirmDlg('Revert', 'Discard unsaved changes?', { danger: true, okLabel: 'Discard' })) return;
      this.dirty = false;
      await this.render();
    }) }, 'Revert');
    this.el.append(h('div', { class: 'side-save' }, this.status, this.revertBtn, this.saveBtn));
    body.scrollTop = st;
  }

  steeringItem(s, i) {
    const item = h('div', { class: `sitem ${s.enabled === false ? 'off' : ''}` });
    const ta = h('textarea', { rows: Math.min(8, Math.max(2, Math.ceil((s.text || '').length / 38))), value: s.text || '', placeholder: 'e.g. Run the unit tests before finishing.',
      oninput: (e) => { s.text = e.target.value; this.setDirty(); } });
    const chips = CONTEXTS.map(c => {
      const chip = h('button', { class: `chip ${(s.contexts || []).includes(c) ? 'on' : ''}`, title: `Apply in ${c} prompts`, onclick: () => {
        s.contexts = (s.contexts || []).filter(x => x !== c);
        if (!chip.classList.contains('on')) s.contexts.push(c);
        chip.classList.toggle('on');
        this.setDirty();
      } }, c);
      return chip;
    });
    const en = h('input', { type: 'checkbox', checked: s.enabled !== false, onchange: (e) => { s.enabled = e.target.checked; item.classList.toggle('off', !e.target.checked); this.setDirty(); } });
    item.append(ta, h('div', { class: 'row wrap', style: { gap: '4px' } },
      h('label', { class: 'chk', title: 'Enabled' }, en), chips, h('span', { class: 'grow' }),
      s.source ? h('span', { class: 'badge purple', title: 'Added from an Adapt session' }, s.source) : null,
      h('button', { class: 'iconbtn', title: 'Move up', disabled: i === 0, onclick: () => { [this.steering[i - 1], this.steering[i]] = [this.steering[i], this.steering[i - 1]]; this.setDirty(); this.draw(); } }, icon('arrowUp')),
      h('button', { class: 'iconbtn', title: 'Remove', onclick: () => { this.steering.splice(i, 1); this.setDirty(); this.draw(); } }, icon('trash'))));
    return item;
  }

  /**
   * Popup prompt editor.
   * mode 'new': add a prompt; 'edit': change prompt #index of this scope; 'customize': save a copy of an
   * inherited (default / other scope) prompt into this scope. Saving writes the scope right away.
   */
  promptDialog({ mode, p = { name: '', description: '', content: '' }, index = -1 }) {
    const builtin = BUILTIN[sanitize(p.name).toLowerCase()];
    const name = h('input', { type: 'text', class: 'mono', value: p.name || '', placeholder: 'name (letters, digits, _), e.g. security', disabled: mode === 'customize' });
    const ref = h('span', { class: 'mono muted', style: { fontSize: '12px' } }, `Insert with ${varOf(p.name)}`);
    name.addEventListener('input', () => { ref.textContent = `Insert with ${varOf(name.value)}`; });
    const desc = h('input', { type: 'text', value: p.description || '', placeholder: 'description (optional)' });
    const ta = h('textarea', { class: 'prompt', value: p.content || '', spellcheck: 'false', placeholder: 'Prompt text…' });
    const original = JSON.stringify([p.name || '', p.description || '', p.content || '']);
    const changed = () => JSON.stringify([name.value, desc.value, ta.value]) !== original;
    const dlg = modal({
      title: mode === 'new' ? 'New prompt' : h('span', null, mode === 'customize' ? 'Customize ' : 'Edit ', h('span', { class: 'mono' }, varOf(p.name))),
      xwide: true,
      persistent: true,
      body: [
        h('div', { class: 'row wrap' },
          mode === 'customize' ? h('span', { class: 'badge' }, `from ${p.scope}`) : h('span', { class: 'badge' }, `${this.scope} scope`),
          builtin ? h('span', { class: 'badge blue' }, `template for ${builtin}`) : null,
          mode === 'customize' ? h('span', { class: 'hint' }, `Saving stores this copy in the ${this.scope} scope; it overrides the ${p.scope} version. Delete the copy later to go back.`) : null),
        h('div', { class: 'row', style: { gap: '10px', alignItems: 'flex-end' } },
          h('label', { class: 'field', style: { flex: '0 0 260px' } }, h('span', null, 'Name'), name),
          h('label', { class: 'field grow' }, h('span', null, 'Description'), desc)),
        ref,
        h('label', { class: 'field' }, h('span', null, 'Prompt'), ta),
        h('div', { class: 'hint' }, 'Available: $COMMENTS, $HISTORY, $DETAILS, $RESPONSE_FILE, $COMPARE, $BRANCH, $BASE, $PROJECT_DIR, $SESSIONS / $CURRENT_STEERING (adapt), other $<NAME>_PROMPT. Steering is appended automatically. Agent comments: have the agent write {"comments": [{"file", "line", "endLine", "severity", "text"}]} to $RESPONSE_FILE.'),
      ],
      buttons: [
        { label: 'Cancel', onClick: async () => !changed() || await confirmDlg('Discard changes', 'Close the editor and discard your changes?', { danger: true, okLabel: 'Discard' }) ? undefined : false },
        { label: mode === 'customize' ? `Save to ${this.scope}` : 'Save', busyLabel: 'Saving…', primary: true, onClick: async () => {
          const n = sanitize(name.value);
          if (!n) { toast('The prompt needs a name', 'warn'); name.focus(); return false; }
          if (!ta.value.trim()) { toast('The prompt is empty', 'warn'); ta.focus(); return false; }
          const clash = this.prompts.some((x, i) => i !== index && sanitize(x.name).toLowerCase() === n.toLowerCase());
          if (clash) { toast(`A ${this.scope} prompt named ${varOf(n)} already exists`, 'warn'); return false; }
          const entry = { ...(index >= 0 ? this.prompts[index] : {}), name: name.value.trim(), description: desc.value, content: ta.value };
          if (index >= 0) this.prompts[index] = entry; else this.prompts.push(entry);
          this.dirty = true;
          await this.save();
        } },
      ],
    });
    setTimeout(() => (mode === 'new' ? name : ta).focus(), 0);
    return dlg;
  }

  promptItem(p, i) {
    const builtin = BUILTIN[sanitize(p.name).toLowerCase()];
    return h('div', { class: 'sitem prompt-row', title: 'Click to edit', onclick: () => this.promptDialog({ mode: 'edit', p, index: i }) },
      h('div', { class: 'row' },
        h('span', { class: 'mono ellipsis' }, p.name ? varOf(p.name) : '(unnamed)'),
        builtin ? h('span', { class: 'badge blue', title: `Template for ${builtin} (overrides the default)` }, builtin) : null,
        h('span', { class: 'grow' }),
        h('button', { class: 'iconbtn', title: 'Edit', onclick: (e) => { e.stopPropagation(); this.promptDialog({ mode: 'edit', p, index: i }); } }, icon('pencil')),
        h('button', { class: 'iconbtn', title: builtin ? 'Remove override (falls back to the default)' : 'Remove', onclick: guard(async (e) => {
          e.stopPropagation();
          if (!await confirmDlg('Remove prompt', `Remove ${varOf(p.name)} from the ${this.scope} scope?${builtin ? ' The default template is used again.' : ''}`, { danger: true, okLabel: 'Remove' })) return;
          this.prompts.splice(i, 1);
          this.dirty = true;
          await this.save();
        }) }, icon('trash'))),
      p.description ? h('div', { class: 'muted ellipsis', style: { fontSize: '12px' } }, p.description) : null);
  }

  async save() {
    // Re-read the scope from disk so Settings-tab edits (prompts, hooks, …) are preserved.
    const fresh = await api('/api/settings');
    const cur = fresh[this.scope] || {};
    cur.steering = this.steering.filter(s => (s.text || '').trim());
    delete cur.skills;
    cur.prompts = this.prompts.filter(p => (p.name || '').trim() || (p.content || '').trim());
    if (cur.prompts.some(p => !sanitize(p.name))) { toast('Every prompt needs a name', 'warn'); return; }
    const names = cur.prompts.map(p => sanitize(p.name).toLowerCase());
    if (new Set(names).size !== names.length) { toast('Prompt names must be unique', 'warn'); return; }
    this.data = await api('/api/settings/save', { scope: this.scope, settings: cur });
    S.settings = this.data;
    this.steering = clone(this.data[this.scope].steering);
    this.prompts = clone(this.data[this.scope].prompts);
    this.dirty = false;
    toast(`Saved ${this.scope} steering & prompts`, 'ok', 2000);
    this.draw();
  }
}

function sectionEl(title, content) {
  return h('div', { class: 'section' }, h('div', { class: 'section-title', style: { cursor: 'default' } }, h('span', { class: 'grow' }, title)), content);
}
