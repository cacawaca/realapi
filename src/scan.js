// Splits JavaScript and TypeScript into code, comments and strings (from https://github.com/cacawaca/codeskim),
// then into tokens. Nothing here evaluates anything.

const WORD = /[\p{ID_Start}$_][\p{ID_Continue}$\u200c\u200d]*/uy;
const NUMBER = /\d[\w.]*/y;
function matchAt(regex, text, index) {
  regex.lastIndex = index;
  return regex.exec(text)?.[0] ?? null;
}

const blankOut = (text) => text.replace(/[^\r\n]/g, ' ');

class Scanner {
  constructor(text, lang) {
    this.text = text;
    this.n = text.length;
    this.lang = lang;
    this.i = 0;
    this.out = [];
    this.copied = 0;
    this.comments = [];
    this.strings = [];
    this.jsxFailures = 0;
  }

  replace(from, to, value) {
    this.out.push(this.text.slice(this.copied, from), value);
    this.copied = to;
  }

  hide(from, to) {
    if (to > from) this.replace(from, to, blankOut(this.text.slice(from, to)));
  }

  comment(start, end, kind) {
    this.hide(start, end);
    this.comments.push({ start, end, kind });
    this.i = end;
  }

  lineComment(kind = 'line') {
    let end = this.text.indexOf('\n', this.i);
    if (end < 0) end = this.n;
    else if (this.text[end - 1] === '\r') end--;
    this.comment(this.i, Math.max(end, this.i), kind);
  }

  blockComment(open, close, nested = false) {
    const start = this.i;
    let i = start + open.length;
    for (let depth = 1; depth;) {
      const end = this.text.indexOf(close, i);
      if (end < 0) { i = this.n; break; }
      const inner = nested ? this.text.indexOf(open, i) : -1;
      if (inner >= 0 && inner < end) { depth++; i = inner + open.length; } else { depth--; i = end + close.length; }
    }
    this.comment(start, i, 'block');
  }

  // A string whose content [from, to) has nothing interpolated.
  string(start, from, to, end, kind) {
    this.hide(from, to);
    this.strings.push({ start, end, from, to, kind, plain: true });
    this.i = end;
  }

  // Reads string content until `close`; `holes` finds interpolated code. Used by every language but JS regexes.
  // options: escape, multiline, doubled (the quote is escaped by doubling), greedy, pythonBraces,
  // hole(i) -> { open, code, close } for interpolated code, { skip } for characters that only look like it, or null
  quoted(start, from, close, kind, options = {}) {
    const { text, n } = this;
    const record = { start, end: n, from, to: n, kind, plain: true };
    this.strings.push(record);
    let segment = from;
    let i = from;
    let end = n;
    while (i < n) {
      const c = text[i];
      if (options.escape && c === '\\' && !options.hole?.(i)) {
        if (options.pythonBraces && text[i + 1] === '{') { i++; continue; } // f"\{x}" still interpolates x
        i += text[i + 1] === '\r' && text[i + 2] === '\n' ? 3 : 2;
        continue;
      }
      if (text.startsWith(close, i)) {
        if (options.doubled && text.startsWith(close, i + close.length)) { i += 2 * close.length; continue; }
        // Kotlin: `""""` closes with the last three quotes.
        if (options.greedy) while (text[i + close.length] === close[0]) i++;
        record.to = i;
        end = i + close.length;
        break;
      }
      if (c === '\n' && !options.multiline) {
        record.to = end = text[i - 1] === '\r' ? i - 1 : i;
        break;
      }
      const hole = options.hole?.(i);
      if (hole?.skip) { i += hole.skip; continue; }
      if (hole) {
        record.plain = false;
        this.hide(segment, i);
        this.replace(i, i + hole.open, '('.padStart(hole.open));
        this.i = i + hole.open;
        hole.code();
        const after = Math.min(this.i + hole.close, n);
        if (after > this.i) this.replace(this.i, after, ')'.padEnd(after - this.i));
        i = segment = after;
        continue;
      }
      i++;
    }
    i = Math.min(i, n);
    if (record.to > segment) this.hide(segment, Math.min(record.to, n));
    record.end = Math.min(end, n);
    record.to = Math.min(record.to, n);
    this.i = record.end;
    return end;
  }

  finish() {
    this.out.push(this.text.slice(this.copied));
    return { code: this.out.join(''), comments: this.comments, strings: this.strings };
  }

  snapshot() {
    return { i: this.i, copied: this.copied, out: this.out.length, comments: this.comments.length, strings: this.strings.length };
  }

  restore(mark) {
    this.i = mark.i;
    this.copied = mark.copied;
    this.out.length = mark.out;
    this.comments.length = mark.comments;
    this.strings.length = mark.strings;
  }
}


// After these words an expression follows, so `/` starts a regex and `<` may start JSX.
const EXPRESSION_AFTER = new Set(['return', 'typeof', 'case', 'in', 'of', 'delete', 'void', 'throw', 'new', 'instanceof', 'else', 'do',
  'yield', 'await', 'default', 'extends', 'export', 'finally', 'try']);
const BLOCK_AFTER = new Set(['else', 'do', 'try', 'finally']);

function regexEnd(text, start) {
  let inClass = false;
  for (let i = start + 1; i < text.length; i++) {
    const c = text[i];
    if (c === '\n' || c === '\r') return 0;
    if (c === '\\') i++;
    else if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    else if (c === '/' && !inClass) return i;
  }
  return 0;
}

// Scans code up to the end, or up to an unmatched `}` when `nested`. Returns false when that brace is missing.
function jsCode(s, nested) {
  const { text, n } = s;
  const stack = [];
  let value = false; // does the previous token end an expression?
  let prev = ''; // previous token
  let newline = false;
  const token = (length, isValue, name = text.slice(s.i, s.i + length)) => {
    s.i += length;
    value = isValue;
    prev = name;
    newline = false;
  };
  while (s.i < n) {
    const c = text[s.i];
    const next = text[s.i + 1];
    if (c === '\n') { newline = true; s.i++; continue; }
    if (c <= ' ') { s.i++; continue; }
    if (c === '/' && next === '/') { s.lineComment(); continue; }
    if (c === '/' && next === '*') { s.blockComment('/*', '*/'); continue; }
    if (c === '#' && next === '!' && s.i <= 1) { s.lineComment(); continue; }
    if (c === '/') {
      const end = value ? 0 : regexEnd(text, s.i);
      if (end) {
        s.string(s.i, s.i + 1, end, end + 1, 'regex');
        token(matchAt(/[a-z]*/y, text, s.i).length, true, 'regex');
      } else token(1, false);
      continue;
    }
    if (c === '"' || c === "'") {
      s.quoted(s.i, s.i + 1, c, 'string', { escape: true });
      token(0, true, 'string');
      continue;
    }
    if (c === '`') {
      s.quoted(s.i, s.i + 1, '`', 'template', { escape: true, multiline: true, hole: (i) => (text[i] === '$' && text[i + 1] === '{'
        ? { open: 2, close: 1, code: () => jsCode(s, true) } : null) });
      token(0, true, 'template');
      continue;
    }
    const word = matchAt(WORD, text, s.i);
    if (word) {
      if (word === 'await' && prev === 'for') { s.i += 5; continue; } // `for await (`
      const property = prev === '.' || prev === '?.' || prev === '#';
      token(word.length, property || !EXPRESSION_AFTER.has(word), property ? 'name' : word);
      continue;
    }
    const number = matchAt(NUMBER, text, s.i);
    if (number) { token(number.length, true, 'number'); continue; }
    if (c === '(') {
      stack.push({ c, control: prev === 'if' || prev === 'while' || prev === 'for' || prev === 'with' });
      token(1, false);
    } else if (c === '[') {
      stack.push({ c });
      token(1, false);
    } else if (c === '{') {
      const block = value || prev === '' || prev === ';' || prev === '{' || prev === '}' || prev === '=>' || prev === ')' || BLOCK_AFTER.has(prev)
        || (prev === ':' && stack.at(-1)?.block !== false && stack.at(-1)?.c === '{');
      stack.push({ c, block });
      token(1, false);
    } else if (c === ')' || c === ']') {
      const open = c === ')' ? '(' : '[';
      const top = stack.at(-1)?.c === open ? stack.pop() : null;
      token(1, !top?.control);
    } else if (c === '}') {
      while (stack.length && stack.at(-1).c !== '{') stack.pop();
      if (!stack.length) {
        if (nested) return true;
        token(1, false);
      } else token(1, !stack.pop().block);
    } else if (c === '<' && !value && s.lang !== 'ts' && jsx(s)) token(0, true, 'jsx');
    else if (c === '=' && next === '>') token(2, false);
    else if (c === '.' && text.startsWith('...', s.i)) token(3, false);
    else if (c === '?' && next === '.' && !/\d/.test(text[s.i + 2] ?? '')) token(2, false);
    else if ((c === '+' || c === '-') && next === c) token(2, value);
    else if (c === '!' && value && next !== '=' && !newline) token(1, true); // TypeScript `x!`
    else token(1, false);
  }
  return !nested;
}

const JSX_NAME = /[\p{ID_Start}$_][\p{ID_Continue}$.:-]*/uy;

// Tries to read a JSX element at `<`. TypeScript also uses `<` for type parameters, so on failure nothing is consumed.
function jsx(s) {
  if (s.jsxFailures > 50) return false;
  const mark = s.snapshot();
  if (jsxElement(s)) return true;
  s.restore(mark);
  s.jsxFailures++;
  return false;
}

function skipSpaceAndComments(s) {
  for (;;) {
    while (s.i < s.n && /\s/.test(s.text[s.i])) s.i++;
    if (s.text.startsWith('//', s.i)) s.lineComment();
    else if (s.text.startsWith('/*', s.i)) s.blockComment('/*', '*/');
    else return;
  }
}

function jsxBraces(s) {
  s.i++;
  if (!jsCode(s, true)) return false;
  s.i++;
  return true;
}

function jsxElement(s) {
  const { text } = s;
  s.i++;
  skipSpaceAndComments(s);
  const name = matchAt(JSX_NAME, text, s.i);
  if (name) {
    s.i += name.length;
    if (text[s.i] === '<') { // <Select<Option> ...>
      const args = matchAt(/<[^(){};]*?>(?=[\s/>])/y, text, s.i);
      if (!args) return false;
      s.i += args.length;
    }
  } else if (text[s.i] !== '>') return false;
  for (;;) {
    skipSpaceAndComments(s);
    const c = text[s.i];
    if (c === '>') { s.i++; return jsxChildren(s); }
    if (c === '/' && text[s.i + 1] === '>') { s.i += 2; return true; }
    if (c === '{') { if (!jsxBraces(s)) return false; continue; }
    const attribute = matchAt(JSX_NAME, text, s.i);
    if (!attribute) return false;
    s.i += attribute.length;
    skipSpaceAndComments(s);
    if (text[s.i] !== '=') {
      if (attribute === 'extends') return false; // <T extends U>(x) => ...
      continue;
    }
    s.i++;
    skipSpaceAndComments(s);
    const q = text[s.i];
    if (q === '"' || q === "'") {
      if (s.quoted(s.i, s.i + 1, q, 'string', { multiline: true }) >= s.n) return false;
    } else if (q === '{') { if (!jsxBraces(s)) return false; } else if (q === '<') { if (!jsxElement(s)) return false; } else return false;
  }
}

function jsxChildren(s) {
  const { text, n } = s;
  let segment = s.i;
  while (s.i < n) {
    const c = text[s.i];
    if (c !== '<' && c !== '{') { s.i++; continue; }
    s.hide(segment, s.i);
    if (c === '{') { if (!jsxBraces(s)) return false; } else {
      const closing = matchAt(/<\s*\/\s*[\p{ID_Continue}$.:-]*\s*>/uy, text, s.i);
      if (closing) { s.i += closing.length; return true; }
      if (!jsxElement(s)) return false;
    }
    segment = s.i;
  }
  return false;
}

/**
 * code: same length as the text, with comments, string contents and JSX text replaced by spaces.
 * @param {'ts'|'tsx'|'jsx'} lang  'ts' never reads `<` as JSX
 */
export function scan(text, lang) {
  const s = new Scanner(text, lang);
  jsCode(s, false);
  return s.finish();
}

export const langOf = (path) => (/\.[cm]?ts$/i.test(path) ? 'ts' : /\.tsx$/i.test(path) ? 'tsx' : 'jsx');

/**
 * Tokens: { t: 'id'|'str'|'tpl'|'re'|'num'|'p', v, start, end, nl, doc }
 *   v    text of the token; for 'str' the value without quotes
 *   nl   a line break comes before it
 *   doc  offset range of the last JSDoc block between the previous token and this one
 * @param {boolean} [holes]  also return the code inside `${...}`; the template itself is then left out
 */
export function tokenize(text, lang, holes = false) {
  const { code, comments, strings } = scan(text, lang);
  const byStart = new Map(strings.map((s) => [s.start, s]));
  const docs = comments.filter((c) => c.kind === 'block' && text.startsWith('/**', c.start) && c.end - c.start > 4);
  const tokens = [];
  let d = 0;
  let last = 0;
  const push = (t, v, start, end) => {
    let doc = null;
    while (d < docs.length && docs[d].end <= start) doc = docs[d++];
    tokens.push({ t, v, start, end, nl: code.slice(last, start).includes('\n'), doc });
    last = end;
  };
  for (let i = 0; i < code.length;) {
    const c = code[i];
    if (c <= ' ' || c === '\ufeff') { i++; continue; }
    const s = byStart.get(i);
    if (s) {
      if (holes && !s.plain) { i++; continue; }
      const raw = text.slice(s.from, s.to);
      push(s.kind === 'string' ? 'str' : s.kind === 'regex' ? 're' : 'tpl', s.kind === 'string' ? unescape(raw) : raw, i, Math.max(s.end, i + 1));
      i = Math.max(s.end, i + 1);
      continue;
    }
    const word = matchAt(WORD, code, i);
    if (word) { push('id', word, i, i + word.length); i += word.length; continue; }
    const number = matchAt(NUMBER, code, i);
    if (number) { push('num', number, i, i + number.length); i += number.length; continue; }
    const p = code.startsWith('...', i) ? '...' : code.startsWith('=>', i) ? '=>' : code.startsWith('?.', i) && !/\d/.test(code[i + 2]) ? '?.' : c;
    push('p', p, i, i + p.length);
    i += p.length;
  }
  return tokens;
}

function unescape(raw) {
  if (!raw.includes('\\')) return raw;
  try { return JSON.parse(`"${raw.replace(/\\'/g, "'").replace(/(?<!\\)"/g, '\\"')}"`); } catch { return raw; }
}

// 1-based line number for an offset.
export function lineFinder(text) {
  const starts = [0];
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  return (offset) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (starts[middle] <= offset) low = middle;
      else high = middle - 1;
    }
    return low + 1;
  };
}
