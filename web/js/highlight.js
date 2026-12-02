// Small line-based syntax highlighter (no libraries): TS/JS, JSON, C#, CSS/SCSS/LESS, HTML.
// tokenize(lang, line, state) -> { tokens: [[type, text], ...], state }
// State is carried between lines (block comments, template/verbatim strings, tags, bracket depth).

const set = (s) => new Set(s.split(/\s+/).filter(Boolean));

const JS_KW = set(`break case catch class const continue debugger default delete do else export extends finally for from function
  if import in instanceof let new of return static super switch throw try typeof var void while with yield async await get set as`);
const TS_KW = set(`abstract declare enum implements interface keyof namespace private protected public readonly type infer is satisfies
  override module unique asserts`);
const JS_CONST = set('true false null undefined NaN Infinity this');
const JS_TYPES = set('string number boolean any unknown never void object symbol bigint');
const CS_KW = set(`abstract as base break case catch checked class const continue default delegate do else enum event explicit extern
  finally fixed for foreach goto if implicit in interface internal is lock namespace new operator out override params private
  protected public readonly ref return sealed sizeof stackalloc static struct switch throw try typeof unchecked unsafe using
  virtual volatile while add alias ascending async await by descending dynamic equals from get global group init into join let
  nameof notnull on orderby partial record remove select set unmanaged value var when where with yield required file scoped`);
const CS_CONST = set('true false null this');
const CS_TYPES = set('bool byte sbyte char decimal double float int uint nint nuint long ulong short ushort object string void');

const LANGS = {
  js: { kw: JS_KW, consts: JS_CONST, types: JS_TYPES, template: true, decorators: true, regexHint: true },
  ts: { kw: new Set([...JS_KW, ...TS_KW]), consts: JS_CONST, types: JS_TYPES, template: true, decorators: true },
  cs: { kw: CS_KW, consts: CS_CONST, types: CS_TYPES, verbatim: true, preproc: true, builtinKw: true, pascalMembers: true },
  json: { kw: new Set(), consts: set('true false null'), types: new Set(), jsonKeys: true },
};

export function langFor(path) {
  const m = /\.([a-z0-9]+)$/i.exec(path || '');
  const ext = m ? m[1].toLowerCase() : '';
  if (['js', 'mjs', 'cjs', 'jsx'].includes(ext)) return 'js';
  if (['ts', 'mts', 'cts', 'tsx'].includes(ext)) return 'ts';
  if (['cs', 'csx'].includes(ext)) return 'cs';
  if (['json', 'jsonc', 'json5'].includes(ext)) return 'json';
  if (['css', 'scss', 'less'].includes(ext)) return 'css';
  if (['html', 'htm', 'xhtml', 'xml', 'svg', 'vue', 'razor', 'cshtml'].includes(ext)) return 'html';
  return null;
}

export function initialState() { return { mode: 0, depth: 0 }; }

export function tokenize(lang, line, state) {
  if (lang === 'css') return css(line, state);
  if (lang === 'html') return html(line, state);
  return clike(line, state, LANGS[lang] || LANGS.js);
}

// ------------------------------------------------------------------ C-like (JS/TS/C#/JSON)

const ID_START = /[A-Za-z_$]/;

/** C#: PascalCase is used for types and members alike; guess which one this word is from its neighbours. */
function pascalKind(w, before, after) {
  if (/^I[A-Z]/.test(w)) return 'type';                                                    // interface
  if (/\b(new|as|is|typeof|class|struct|interface|record|enum|using|namespace|where|catch)\s*\(?\s*$/.test(before)) return 'type';
  if (/<\s*$/.test(before) || /^\s*>/.test(after)) return 'type';                          // generic argument
  if (/^\s*(<|\[\]|\?\s+[A-Za-z_@]|\s+[A-Za-z_@])/.test(after)) return 'type';          // declaration: Foo x, Foo<T>, Foo[] x, Foo? x
  if (/\(\s*$/.test(before) && /^\s*\)\s*[A-Za-z_@(]/.test(after)) return 'type';       // cast
  if (/\[\s*$/.test(before) && /^\s*\]/.test(after)) return 'type';                      // attribute
  if (/^\s*\./.test(after) && !/\.\s*$/.test(before)) return 'type';                     // static access: File.Exists
  return 'prop';                                                                           // property / field / enum member
}
function clike(line, st, cfg) {
  const out = [];
  let mode = st.mode, depth = st.depth;
  let i = 0;
  const n = line.length;
  const push = (t, s) => { if (s) out.push([t, s]); };
  while (i < n) {
    if (mode === 1) { // block comment
      const e = line.indexOf('*/', i);
      if (e < 0) { push('com', line.slice(i)); i = n; break; }
      push('com', line.slice(i, e + 2)); i = e + 2; mode = 0; continue;
    }
    if (mode === 2) { // JS template literal
      let j = i;
      while (j < n && line[j] !== '`') { if (line[j] === '\\') j++; j++; }
      if (j >= n) { push('str', line.slice(i)); i = n; break; }
      push('str', line.slice(i, j + 1)); i = j + 1; mode = 0; continue;
    }
    if (mode === 3) { // C# verbatim string ("" escapes a quote)
      let j = i;
      while (j < n) { if (line[j] === '"') { if (line[j + 1] === '"') { j += 2; continue; } break; } j++; }
      if (j >= n) { push('str', line.slice(i)); i = n; break; }
      push('str', line.slice(i, j + 1)); i = j + 1; mode = 0; continue;
    }
    const c = line[i], c2 = line[i + 1];
    if (c === '/' && c2 === '/') { push('com', line.slice(i)); break; }
    if (c === '/' && c2 === '*') { push('com', '/*'); i += 2; mode = 1; continue; }
    if (cfg.preproc && c === '#' && line.slice(0, i).trim() === '') { push('meta', line.slice(i)); break; }
    if (cfg.template && c === '`') { push('str', '`'); i++; mode = 2; continue; }
    if (cfg.verbatim && (c === '@' || c === '$')) {
      const pre = c2 === '"' ? 1 : ((c2 === '@' || c2 === '$') && line[i + 2] === '"') ? 2 : 0;
      if (pre) {
        const prefix = line.slice(i, i + pre);
        if (prefix.includes('@')) { push('str', line.slice(i, i + pre + 1)); i += pre + 1; mode = 3; continue; }
        const j = scanString(line, i + pre, '"');
        push('str', line.slice(i, j)); i = j; continue;
      }
    }
    if (c === '"' || c === "'") {
      const j = scanString(line, i, c);
      const s = line.slice(i, j);
      let t = 'str';
      if (cfg.jsonKeys && /^\s*:/.test(line.slice(j))) t = 'prop';
      push(t, s); i = j; continue;
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(c2 || ''))) {
      const m = /^(0[xX][0-9a-fA-F_]+|0[bB][01_]+|[0-9][0-9_]*\.?[0-9_]*(?:[eE][+-]?[0-9]+)?|\.[0-9]+(?:[eE][+-]?[0-9]+)?)[a-zA-Z]*/.exec(line.slice(i));
      const s = m ? m[0] : c;
      push('num', s); i += s.length; continue;
    }
    if (ID_START.test(c)) {
      const w = /^[A-Za-z_$][\w$]*/.exec(line.slice(i))[0];
      let t = 'id';
      const before = line.slice(0, i), after = line.slice(i + w.length);
      if (cfg.kw.has(w)) t = 'kw';
      else if (cfg.consts.has(w)) t = 'const';
      else if (cfg.types.has(w)) t = cfg.builtinKw ? 'kw' : 'type';
      else if (cfg.pascalMembers && /\bnew\s+$/.test(before) && /^[A-Z]/.test(w)) t = 'type';
      else if (/^\s*\(/.test(after)) t = 'fn';
      else if (/^[A-Z]/.test(w)) t = cfg.pascalMembers ? pascalKind(w, before, after) : 'type';
      else if (cfg.jsonKeys) t = 'id';
      push(t, w); i += w.length; continue;
    }
    if (cfg.decorators && c === '@') {
      const m = /^@[\w.$]+/.exec(line.slice(i));
      if (m) { push('meta', m[0]); i += m[0].length; continue; }
    }
    if (c === '{' || c === '[' || c === '(') { push('br' + (depth % 3), c); depth++; i++; continue; }
    if (c === '}' || c === ']' || c === ')') { depth = Math.max(0, depth - 1); push('br' + (depth % 3), c); i++; continue; }
    // run of other characters (operators, whitespace)
    let j = i + 1;
    while (j < n && !/[\w$"'`/@#{}[\]()]/.test(line[j])) j++;
    push(/[=<>!+\-*%&|^~?:]/.test(c) ? 'op' : '', line.slice(i, j));
    i = j;
  }
  return { tokens: out, state: { mode, depth } };
}

function scanString(line, i, q) {
  let j = i + 1;
  while (j < line.length && line[j] !== q) { if (line[j] === '\\') j++; j++; }
  return Math.min(line.length, j + 1);
}

// ------------------------------------------------------------------ CSS / SCSS / LESS

function css(line, st) {
  const out = [];
  let mode = st.mode, depth = st.depth;
  let i = 0;
  const n = line.length;
  const push = (t, s) => { if (s) out.push([t, s]); };
  let inValue = false;
  while (i < n) {
    if (mode === 1) {
      const e = line.indexOf('*/', i);
      if (e < 0) { push('com', line.slice(i)); i = n; break; }
      push('com', line.slice(i, e + 2)); i = e + 2; mode = 0; continue;
    }
    const c = line[i], c2 = line[i + 1];
    if (c === '/' && c2 === '*') { push('com', '/*'); i += 2; mode = 1; continue; }
    if (c === '/' && c2 === '/') { push('com', line.slice(i)); break; }
    if (c === '"' || c === "'") { const j = scanString(line, i, c); push('str', line.slice(i, j)); i = j; continue; }
    if (c === '{') { push('br' + (depth % 3), c); depth++; inValue = false; i++; continue; }
    if (c === '}') { depth = Math.max(0, depth - 1); push('br' + (depth % 3), c); inValue = false; i++; continue; }
    if (c === ';') { push('', c); inValue = false; i++; continue; }
    if (c === '@') { const m = /^@[\w-]+/.exec(line.slice(i)); const s = m ? m[0] : c; push('at', s); i += s.length; continue; }
    const rest = line.slice(i);
    // at top level, or when a '{' follows before ';' / '}' (nested SCSS selectors), we're in a selector
    const selectorCtx = depth === 0 || (!inValue && /^[^;{}]*\{/.test(rest));
    if (inValue) {
      if (c === '#') { const m = /^#[0-9a-fA-F]{3,8}\b/.exec(rest); if (m) { push('num', m[0]); i += m[0].length; continue; } }
      if (/[0-9.-]/.test(c) && /^-?(\d+\.?\d*|\.\d+)/.test(rest)) { const m = /^-?(\d+\.?\d*|\.\d+)(%|[a-zA-Z]+)?/.exec(rest); push('num', m[0]); i += m[0].length; continue; }
      if (c === '!') { const m = /^!\s*important/.exec(rest); if (m) { push('kw', m[0]); i += m[0].length; continue; } }
      if (/[A-Za-z_-]/.test(c)) {
        const w = /^[\w-]+/.exec(rest)[0];
        push(rest[w.length] === '(' ? 'fn' : 'const', w); i += w.length; continue;
      }
      if (c === '(' || c === ')') { push('br' + (depth % 3), c); i++; continue; }
      push('', c); i++; continue;
    }
    if (selectorCtx) {
      if (c === ':' ) { const m = /^::?[\w-]+/.exec(rest); if (m) { push('meta', m[0]); i += m[0].length; continue; } }
      if (/[0-9]/.test(c)) { const m = /^\d+\.?\d*(%|[a-zA-Z]+)?/.exec(rest); push('num', m[0]); i += m[0].length; continue; }
      if (c === '(' || c === ')') { push('br' + (depth % 3), c); i++; continue; }
      if (/[.#&A-Za-z_*\[-]/.test(c)) { const m = /^[.#&]?[\w-]+|^\*|^\[[^\]]*\]/.exec(rest); if (m) { push('sel', m[0]); i += m[0].length; continue; } }
      push('', c); i++; continue;
    }
    // property context
    if (/[A-Za-z_-]/.test(c)) {
      const w = /^[\w-]+/.exec(rest)[0];
      const after = line.slice(i + w.length);
      push(/^\s*:/.test(after) ? 'prop' : 'id', w); i += w.length; continue;
    }
    if (c === ':') { push('', c); inValue = true; i++; continue; }
    push('', c); i++;
  }
  return { tokens: out, state: { mode, depth } };
}

// ------------------------------------------------------------------ HTML (with embedded <script>/<style>)

// modes: 0 text, 1 comment, 2 inside a tag, 3 embedded script, 4 embedded style
function html(line, st) {
  const out = [];
  let mode = st.mode, depth = st.depth, sub = st.sub || null, pendingEmbed = st.pendingEmbed || 0;
  let i = 0;
  const n = line.length;
  const push = (t, s) => { if (s) out.push([t, s]); };
  while (i < n) {
    if (mode === 1) {
      const e = line.indexOf('-->', i);
      if (e < 0) { push('com', line.slice(i)); i = n; break; }
      push('com', line.slice(i, e + 3)); i = e + 3; mode = 0; continue;
    }
    if (mode === 3 || mode === 4) {
      const close = mode === 3 ? '</script' : '</style';
      const e = line.toLowerCase().indexOf(close, i);
      const seg = line.slice(i, e < 0 ? n : e);
      const r = mode === 3 ? clike(seg, sub || { mode: 0, depth: 0 }, LANGS.js) : css(seg, sub || { mode: 0, depth: 0 });
      out.push(...r.tokens);
      sub = r.state;
      if (e < 0) { i = n; break; }
      i = e; mode = 0; sub = null; continue;
    }
    if (mode === 2) { // attributes
      const c = line[i];
      if (c === '>' || (c === '/' && line[i + 1] === '>')) {
        const s = c === '>' ? '>' : '/>';
        push('pun', s); i += s.length;
        mode = s === '>' && pendingEmbed ? pendingEmbed : 0;
        pendingEmbed = 0;
        continue;
      }
      if (c === '"' || c === "'") { const j = line.indexOf(c, i + 1); const end = j < 0 ? n : j + 1; push('str', line.slice(i, end)); i = end; continue; }
      if (/\s/.test(c)) { let j = i; while (j < n && /\s/.test(line[j])) j++; push('', line.slice(i, j)); i = j; continue; }
      if (c === '=') { push('pun', c); i++; continue; }
      const m = /^[^\s=>"'/]+/.exec(line.slice(i));
      if (m) { push('attr', m[0]); i += m[0].length; continue; }
      push('', c); i++; continue;
    }
    // text
    if (line.startsWith('<!--', i)) { push('com', '<!--'); i += 4; mode = 1; continue; }
    if (line[i] === '<' && /[A-Za-z/!?]/.test(line[i + 1] || '')) {
      const m = /^<\/?[!?]?[\w:.-]*/.exec(line.slice(i));
      const s = m[0];
      const close = s.startsWith('</');
      const name = s.replace(/^<\/?[!?]?/, '').toLowerCase();
      push('pun', close ? '</' : '<');
      push('tag', s.slice(close ? 2 : 1));
      i += s.length;
      mode = 2;
      if (!close && name === 'script') pendingEmbed = 3;
      else if (!close && name === 'style') pendingEmbed = 4;
      depth += close ? -1 : 0;
      continue;
    }
    if (line[i] === '&') { const m = /^&[#\w]+;/.exec(line.slice(i)); if (m) { push('const', m[0]); i += m[0].length; continue; } }
    let j = i + 1;
    while (j < n && line[j] !== '<' && line[j] !== '&') j++;
    push('', line.slice(i, j)); i = j;
  }
  return { tokens: out, state: { mode, depth: Math.max(0, depth), sub, pendingEmbed } };
}
