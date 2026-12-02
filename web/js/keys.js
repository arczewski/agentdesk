// Configurable keyboard shortcuts. Combos look like "Mod+P", "Ctrl+,", "Alt+Shift+W".
// "Mod" is Cmd on macOS and Ctrl elsewhere. Several combos per action are space separated.

export const IS_MAC = navigator.platform.toLowerCase().includes('mac');

export const ACTIONS = {
  quickOpen: 'Go to file',
  searchText: 'Search text in files',
  openFolder: 'Open another folder',
  toggleTerminal: 'Toggle terminal panel',
  newTerminal: 'New terminal',
  newAgentTerminal: 'New agent terminal (+A)',
  save: 'Save file',
  gotoLine: 'Go to line',
  commentLine: 'Comment on current line(s)',
  prevChange: 'Previous change (diff / compare)',
  nextChange: 'Next change (diff / compare)',
  closeTab: 'Close editor tab',
  splitRight: 'Split editor right',
  splitDown: 'Split editor down',
  closeGroup: 'Close editor group',
  moveTabToNextGroup: 'Move tab to next group',
  focusGroup1: 'Focus editor group 1',
  focusGroup2: 'Focus editor group 2',
  focusGroup3: 'Focus editor group 3',
  focusGroup4: 'Focus editor group 4',
  toggleSidebar: 'Toggle sidebar',
  settings: 'Open settings',
  review: 'Run Review',
  fix: 'Run Fix',
  implement: 'Implement…',
};

const CODE_KEYS = {
  Comma: ',', Period: '.', Slash: '/', Backslash: '\\', Semicolon: ';', Quote: "'", BracketLeft: '[', BracketRight: ']',
  Minus: '-', Equal: '=', Backquote: '`', Space: 'space', IntlBackslash: '\\',
};
const ALIASES = { esc: 'escape', up: 'arrowup', down: 'arrowdown', left: 'arrowleft', right: 'arrowright', del: 'delete', return: 'enter', comma: ',', period: '.', backtick: '`', plus: '+' };

/** Physical key name for an event (layout/shift independent for letters, digits, punctuation). */
export function keyName(e) {
  const c = e.code || '';
  if (c.startsWith('Key')) return c.slice(3).toLowerCase();
  if (c.startsWith('Digit')) return c.slice(5);
  if (c.startsWith('Numpad') && /\d$/.test(c)) return c.slice(6);
  if (CODE_KEYS[c]) return CODE_KEYS[c];
  return (e.key || '').toLowerCase();
}

export function parseCombo(str) {
  const parts = str.split('+');
  // a trailing "+" key ("Ctrl++") leaves an empty last part
  let key = parts.pop();
  if (key === '' && parts.length && parts[parts.length - 1] === '') { parts.pop(); key = '+'; }
  const c = { ctrl: false, meta: false, alt: false, shift: false, key: (ALIASES[key.toLowerCase()] || key.toLowerCase()) };
  for (const m of parts.map(x => x.trim().toLowerCase())) {
    if (m === 'mod') { if (IS_MAC) c.meta = true; else c.ctrl = true; }
    else if (m === 'ctrl' || m === 'control') c.ctrl = true;
    else if (m === 'cmd' || m === 'meta' || m === 'super' || m === 'win') c.meta = true;
    else if (m === 'alt' || m === 'option' || m === 'opt') c.alt = true;
    else if (m === 'shift') c.shift = true;
  }
  return c;
}

export function combos(spec) {
  if (!spec || /^\s*none\s*$/i.test(spec)) return [];
  return spec.trim().split(/\s+/).filter(Boolean).map(parseCombo);
}

export function matches(e, c) {
  return e.ctrlKey === c.ctrl && e.metaKey === c.meta && e.altKey === c.alt && e.shiftKey === c.shift && keyName(e) === c.key;
}

/** Combo string from a key event (for the shortcut recorder); null for lone modifiers. */
export function comboFromEvent(e) {
  if (['Control', 'Meta', 'Alt', 'Shift'].includes(e.key)) return null;
  const p = [];
  if (e.ctrlKey) p.push('Ctrl');
  if (e.metaKey) p.push(IS_MAC ? 'Cmd' : 'Meta');
  if (e.altKey) p.push('Alt');
  if (e.shiftKey) p.push('Shift');
  let k = keyName(e);
  if (k.length === 1) k = k.toUpperCase();
  else k = k.charAt(0).toUpperCase() + k.slice(1);
  p.push(k);
  return p.join('+');
}

/** Human label for display, e.g. "Mod+P" → "⌘P" on macOS. */
export function pretty(spec) {
  if (!spec || /^\s*none\s*$/i.test(spec)) return '';
  return spec.trim().split(/\s+/).map(one => {
    const parts = one.split('+');
    if (!IS_MAC) return parts.map(x => (x.toLowerCase() === 'mod' ? 'Ctrl' : x)).join('+');
    const sym = { mod: '⌘', cmd: '⌘', meta: '⌘', ctrl: '⌃', control: '⌃', alt: '⌥', option: '⌥', shift: '⇧' };
    return parts.map(x => sym[x.toLowerCase()] || x).join('');
  }).join('  ·  ');
}

/** The action whose shortcut matches this event, using merged settings. */
export function actionFor(e, shortcuts) {
  for (const [action, spec] of Object.entries(shortcuts || {})) {
    if (typeof spec !== 'string') continue;
    for (const c of combos(spec)) if (matches(e, c)) return action;
  }
  return null;
}
