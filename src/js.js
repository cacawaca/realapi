/**
 * Names a CommonJS file exports, as far as they can be read without running it. ES modules need nothing extra: their
 * exports are part of the syntax. Whatever is computed ends up in `problems`, so callers know that the list has gaps.
 */
import { Parser } from './parse.js';

const EXPORT_STAR = /^__(?:exportStar|export)$/;

/** @returns {{ names: Map<string, object>, stars: string[], problems: string[], whole: object|null }} */
export function jsExports(mod) {
  const result = { names: new Map(), stars: [], problems: [], whole: null };
  if (!mod.isModule) new Reader(mod, result).read();
  return result;
}

class Reader {
  constructor(mod, result) {
    this.mod = mod;
    this.k = mod.tokens;
    this.result = result;
    this.lazy = new Map(); // esbuild: __export(name, { a: () => a })
  }

  v(i) { const t = this.k[i]; return t && (t.t === 'p' || t.t === 'id') ? t.v : undefined; }
  match(i, ...values) { return values.every((v, j) => this.v(i + j) === v); }

  // Length of `exports` or `module.exports` at i, else 0.
  target(i) {
    if (this.v(i - 1) === '.' || this.v(i - 1) === '?.') return 0;
    if (this.v(i) === 'exports') return 1;
    return this.match(i, 'module', '.', 'exports') ? 3 : 0;
  }

  read() {
    const { k, result } = this;
    for (let i = 0; i < k.length; i++) {
      if (k[i].t !== 'id') continue;
      if (k[i].v === '__export' && this.v(i + 1) === '(' && k[i + 2]?.t === 'id' && this.match(i + 3, ',', '{')) this.lazy.set(k[i + 2].v, i + 5);
      if (EXPORT_STAR.test(k[i].v) && this.match(i + 1, '(', 'require', '(') && k[i + 4]?.t === 'str') result.stars.push(k[i + 4].v);
      const length = this.target(i);
      if (!length) continue;
      const after = i + length;
      if (this.v(after) === '.' && k[after + 1]?.t === 'id' && this.assigns(after + 2)) this.name(k[after + 1].v, after + 3, i);
      else if (this.v(after) === '[' && this.assigns(after + 3)) {
        if (k[after + 1].t === 'str') this.name(k[after + 1].v, after + 4, i);
        else this.gap(i, 'names are computed while the file runs');
      } else if (this.assigns(after) && length === 3) this.wholeValue(after + 1);
      else if (this.match(i - 4, 'Object', '.', 'defineProperty', '(') && this.v(after) === ',') {
        if (k[after + 1]?.t === 'str') this.name(k[after + 1].v, -1, i - 4);
        else this.gap(i, 'names are computed while the file runs');
      } else if ((this.v(after) === ')' || this.v(after) === ',') && ['(', ','].includes(this.v(i - 1)) && !this.harmless(i)) this.gap(i, 'exports are filled in by a function call');
    }
    if (!result.names.size && !result.stars.length && !result.whole && !result.problems.length) result.problems.push('no exports found in the source');
  }

  assigns(i) { return this.v(i) === '=' && this.v(i + 1) !== '='; }

  // typeof exports, __exportStar(require("x"), exports), hasOwnProperty.call(exports, p), __esModule checks
  harmless(i) {
    let depth = 0;
    let j = i - 1;
    for (; j >= 0; j--) {
      const v = this.v(j);
      if (v === ')') depth++;
      else if (v === '(' && depth-- === 0) break;
    }
    const callee = this.v(j - 1);
    return EXPORT_STAR.test(callee) || callee === '__toCommonJS' || callee === 'call' || callee === undefined || ['if', 'typeof', '&', '|', '!'].includes(callee);
  }

  gap(i, text) {
    const line = this.mod.lineAt(this.k[i].start);
    if (!this.result.problems.some((p) => p.endsWith(text))) this.result.problems.push(`line ${line}: ${text}`);
  }

  name(name, valueAt, at) {
    if (name === '__esModule') return;
    const known = this.result.names.get(name);
    if (known && (known.kind !== 'value' || valueAt < 0)) return;
    this.result.names.set(name, this.value(name, valueAt, at));
  }

  // The declaration behind a value: a local function or class, or the parameters of a function written in place.
  value(name, i, at) {
    const start = this.k[at].start;
    const decl = { kind: 'value', name, start, end: this.k[i < 0 ? at : i - 2].end, doc: this.k[at].doc, exported: true };
    if (i < 0) { decl.end = this.k[at + 6]?.end ?? decl.end; return decl; }
    const token = this.k[i];
    if (!token) return decl;
    if (token.t === 'id' && !this.continues(i + 1)) {
      const local = this.mod.scope.decls.get(token.v);
      if (local) return local.find((d) => d.kind === 'function' || d.kind === 'class') ?? local[0];
    }
    const parser = new Parser(this.mod.text, this.k, false);
    parser.i = i;
    if (token.v === 'class' && token.t === 'id') {
      const scope = parser.newScope(null, false);
      return { ...parser.classLike(scope, { ...decl, kind: 'class', start: token.start }, name), name, start: token.start };
    }
    parser.skipExpression(true);
    decl.requires = parser.requiredAt(i);
    if (parser.arrowSignature(decl, i)) decl.kind = 'function';
    return decl;
  }

  // Is the identifier before position i only the beginning of a longer expression?
  continues(i) {
    const token = this.k[i];
    return Boolean(token) && !(token.nl || token.v === ';' || token.v === ',' || token.v === '}' || token.v === ')');
  }

  wholeValue(i) {
    const { k, result, mod } = this;
    if (this.v(i) === '{') { this.objectKeys(i + 1); return; }
    if (this.match(i, 'require', '(') && k[i + 2]?.t === 'str' && !this.continues(i + 4)) { result.stars.push(k[i + 2].v); return; }
    if (this.match(i, '__toCommonJS', '(') && this.lazy.has(this.v(i + 2))) { this.objectKeys(this.lazy.get(this.v(i + 2))); return; }
    const decl = this.value('module.exports', i, i);
    if (decl.kind === 'value') {
      const parser = new Parser(mod.text, k, false);
      parser.i = i;
      parser.skipExpression(true);
      const text = mod.text.slice(k[i].start, parser.lastEnd).replace(/\s+/g, ' ');
      this.gap(i, `module.exports is computed: ${text.length > 60 ? `${text.slice(0, 60)}...` : text}`);
      return;
    }
    result.whole = decl;
    if (k[i].t === 'id') this.assignedProperties(k[i].v);
  }

  // const x = function () {}; x.sub = ...; module.exports = x
  assignedProperties(local) {
    for (let i = 0; i < this.k.length; i++) {
      if (this.v(i) === local && this.v(i - 1) !== '.' && this.v(i + 1) === '.' && this.k[i + 2]?.t === 'id' && this.v(i + 2) !== 'prototype' && this.assigns(i + 3)) this.name(this.k[i + 2].v, i + 4, i);
    }
  }

  objectKeys(i) {
    const parser = new Parser(this.mod.text, this.k, false);
    parser.i = i;
    while (!parser.done && !parser.is('}')) {
      if (parser.eat(',')) continue;
      const at = parser.i;
      if (parser.is('...')) { this.gap(at, 'module.exports spreads another object'); parser.skipExpression(true); continue; }
      while (['get', 'set', 'async'].includes(parser.tok.v) && (parser.at(1).t === 'id' || parser.at(1).t === 'str')) parser.i++;
      parser.eat('*');
      const key = parser.tok;
      parser.i++;
      if (key.t !== 'id' && key.t !== 'str') { this.gap(at, 'names are computed while the file runs'); parser.i--; parser.skipExpression(true); if (parser.i === at) parser.i++; continue; }
      if (parser.eat(':')) { this.name(key.v, parser.i, at); parser.skipExpression(true); } else if (parser.is('(')) {
        const end = parser.signature();
        if (!this.result.names.has(key.v)) this.result.names.set(key.v, { kind: 'function', name: key.v, start: key.start, end, doc: this.k[at].doc, exported: true });
      } else this.name(key.v, at, at);
      if (parser.i === at) parser.i++;
    }
  }
}
