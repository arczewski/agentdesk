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
    this.open = new Set();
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
    this.open.clear();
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
    kList.append(h('div', { class: 'pad', style: { paddingTop: '2px' } }, h('button', { class: 'btn small', onclick: () => {
      this.prompts.push({ name: '', description: '', content: '' });
      this.open.add(this.prompts.length - 1);
      this.setDirty(); this.draw();
      const inputs = this.el.querySelectorAll('.prompt-name');
      inputs[inputs.length - 1]?.focus();
    } }, icon('plus', 14), 'Add prompt')));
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
          h('button', { class: 'btn small', title: `Edit a copy in ${this.scope} scope`, onclick: () => this.customizeDialog(p) }, 'Customize')))));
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

  /** Popup editor that saves a copy of an inherited prompt into the current scope. */
  customizeDialog(p) {
    const builtin = BUILTIN[sanitize(p.name).toLowerCase()];
    const desc = h('input', { type: 'text', value: p.description || '', placeholder: 'description' });
    const ta = h('textarea', { class: 'prompt', value: p.content || '', spellcheck: 'false', autofocus: true });
    modal({
      title: h('span', null, 'Customize ', h('span', { class: 'mono' }, varOf(p.name))),
      xwide: true,
      body: [
        h('div', { class: 'row wrap' },
          h('span', { class: 'badge' }, `from ${p.scope}`),
          builtin ? h('span', { class: 'badge blue' }, `template for ${builtin}`) : null,
          h('span', { class: 'hint' }, `Saving stores this copy in the ${this.scope} scope; it overrides the ${p.scope} version. Delete the copy later to go back.`)),
        h('label', { class: 'field' }, h('span', null, 'Description'), desc),
        h('label', { class: 'field' }, h('span', null, 'Prompt'), ta),
        h('div', { class: 'hint' }, 'Available: $COMMENTS, $HISTORY, $DETAILS, $RESPONSE_FILE, $BRANCH, $BASE, $PROJECT_DIR, $SESSIONS / $CURRENT_STEERING (adapt), other $<NAME>_PROMPT. Steering is appended automatically.'),
      ],
      buttons: [{ label: 'Cancel' }, {
        label: `Save to ${this.scope}`, primary: true, onClick: async () => {
          if (!ta.value.trim()) { toast('The prompt is empty', 'warn'); return false; }
          this.prompts.push({ name: p.name, description: desc.value, content: ta.value });
          this.dirty = true;
          await this.save();
        },
      }],
    });
  }

  promptItem(p, i) {
    const isOpen = this.open.has(i);
    const toggle = () => { if (isOpen) this.open.delete(i); else this.open.add(i); this.draw(); };
    const builtin = BUILTIN[sanitize(p.name).toLowerCase()];
    const head = h('div', { class: 'row', style: { cursor: 'pointer' }, onclick: toggle },
      h('span', { class: 'muted', style: { width: '14px' } }, isOpen ? icon('chevronDown', 14) : icon('chevronRight', 14)),
      h('span', { class: 'mono ellipsis' }, p.name ? varOf(p.name) : '(unnamed)'),
      builtin ? h('span', { class: 'badge blue', title: `Template for ${builtin} (overrides the default)` }, builtin) : null,
      h('span', { class: 'muted ellipsis grow', style: { fontSize: '12px' } }, p.description || ''),
      h('button', { class: 'iconbtn', title: builtin ? 'Remove override (falls back to the default)' : 'Remove', onclick: (e) => {
        e.stopPropagation();
        this.prompts.splice(i, 1);
        this.open = new Set([...this.open].filter(x => x !== i).map(x => (x > i ? x - 1 : x)));
        this.setDirty(); this.draw();
      } }, icon('trash')));
    const item = h('div', { class: 'sitem' }, head);
    if (isOpen) {
      const ref = h('span', { class: 'mono muted', style: { fontSize: '11px' } }, `Insert with ${varOf(p.name)}`);
      item.append(
        h('input', { type: 'text', class: 'prompt-name', placeholder: 'name (letters, digits, _)', value: p.name || '', oninput: (e) => { p.name = e.target.value; ref.textContent = `Insert with ${varOf(p.name)}`; this.setDirty(); } }),
        h('input', { type: 'text', placeholder: 'description', value: p.description || '', oninput: (e) => { p.description = e.target.value; this.setDirty(); } }),
        h('textarea', { rows: builtin ? 16 : 9, placeholder: 'Prompt text… (may use $COMMENTS, $HISTORY, $DETAILS, $RESPONSE_FILE, other $X_PROMPT …)', value: p.content || '', spellcheck: 'false', style: { fontFamily: 'var(--mono)', fontSize: '12px' }, oninput: (e) => { p.content = e.target.value; this.setDirty(); } }),
        ref);
    }
    return item;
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
