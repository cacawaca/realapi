/**
 * Reads the declarations of one JavaScript, TypeScript or .d.ts file. A light parser: it knows where statements, types
 * and members begin and end, and keeps their text as it is written. It does not evaluate types.
 *
 * Scope: { ambient, explicit, decls: Map<name, Decl[]>, exports: Map<name, Target>, stars: [{ spec, typeOnly }],
 *          imports: Map<name, Target>, parent }
 * Target: { local, own } | { spec, name } | { entity: [names] }   with name '*' = the namespace, '=' = import x = require();
 *         own = by an `export` in front of the declaration, which leaves out others of the same name
 * Decl: { kind, name, start, end, doc, exported, scope?, members?, heritage?, type?, typeOnly? }
 *   start/end are offsets of the signature: without the body of a function and without comments before it
 */
import { langOf, lineFinder, tokenize } from './scan.js';

const MEMBER_MODIFIERS = new Set(['public', 'private', 'protected', 'static', 'readonly', 'abstract', 'declare', 'override', 'async', 'accessor', 'get', 'set']);
const TYPE_PREFIX = new Set(['keyof', 'unique', 'readonly', 'infer', 'asserts']);
const BLOCK_STATEMENTS = new Set(['if', 'for', 'while', 'try', 'switch', 'do', 'with', 'else', 'catch', 'finally', '{']);
const CLOSE = { '(': ')', '[': ']', '{': '}' };

export const isDeclarationFile = (file) => /\.d\.([^./\\]+\.)?[cm]?ts$/i.test(file);

export function parseModule(text, file) {
  const parser = new Parser(text, tokenize(text, langOf(file)), isDeclarationFile(file));
  const scope = parser.newScope(null, parser.dts);
  parser.statements(scope);
  const module = { file, text, dts: parser.dts, scope, isModule: parser.isModule, ambientModules: parser.ambientModules, globals: parser.globals, tokens: parser.k, lineAt: lineFinder(text) };
  // A file without import or export is a script: its declarations are global and nothing is exported.
  scope.explicit ||= !parser.isModule;
  return module;
}

export class Parser {
  constructor(text, tokens, dts) {
    this.text = text;
    this.k = tokens;
    this.dts = dts;
    this.i = 0;
    this.isModule = false;
    this.ambientModules = []; // declare module "x" { ... }
    this.globals = [];        // declare global { ... }
    this.eof = { t: 'eof', v: '', start: text.length, end: text.length, nl: true, doc: null };
  }

  newScope(parent, ambient) {
    return { ambient, explicit: false, decls: new Map(), exports: new Map(), stars: [], imports: new Map(), parent };
  }

  get tok() { return this.k[this.i] ?? this.eof; }
  at(offset) { return this.k[this.i + offset] ?? this.eof; }
  is(v, offset = 0) { const t = this.at(offset); return t.v === v && (t.t === 'p' || t.t === 'id'); }
  eat(v) { if (!this.is(v)) return false; this.i++; return true; }
  get done() { return this.i >= this.k.length; }
  get lastEnd() { return this.k[this.i - 1]?.end ?? 0; }

  // Moves past a bracketed group; the cursor is on the opening bracket.
  skipGroup() {
    const stack = [];
    for (; !this.done; this.i++) {
      const { t, v } = this.tok;
      if (t !== 'p') continue;
      if (CLOSE[v]) stack.push(CLOSE[v]);
      else if (v === stack.at(-1)) { stack.pop(); if (!stack.length) { this.i++; return; } }
    }
  }

  // Moves past <...>. Arrows are single tokens, so every `>` here closes something.
  skipAngles() {
    for (let depth = 0; !this.done;) {
      const { t, v } = this.tok;
      if (t === 'p' && CLOSE[v]) { this.skipGroup(); continue; }
      this.i++;
      if (t !== 'p') continue;
      if (v === '<') depth++;
      else if (v === '>' && --depth === 0) return;
    }
  }

  // ------------------------------------------------------------------ types

  skipType(insideCondition = false) {
    if (this.is('|') || this.is('&')) this.i++;
    for (;;) {
      this.skipTypeOperand();
      if (this.is('|') || this.is('&')) { this.i++; continue; }
      break;
    }
    if (!insideCondition && this.is('extends') && this.looksConditional()) {
      this.i++;
      this.skipType(true);
      if (!this.eat('?')) return;
      this.skipType();
      if (this.eat(':')) this.skipType();
    }
  }

  looksConditional() {
    const from = this.i++;
    this.skipType(true);
    const yes = this.is('?');
    this.i = from;
    return yes;
  }

  skipTypeOperand() {
    while (this.tok.t === 'id' && TYPE_PREFIX.has(this.tok.v) && this.startsType(1) && !this.at(1).nl) this.i++;
    const { t, v } = this.tok;
    if (v === 'abstract' && this.is('new', 1)) this.i++;
    if (this.is('new') && (this.is('(', 1) || this.is('<', 1))) this.i++;
    if (this.is('<')) this.skipAngles();
    if (this.is('(')) {
      this.skipGroup();
      if (this.eat('=>')) { this.skipType(); return; }
    } else if (this.is('{') || this.is('[')) this.skipGroup();
    else if (this.is('-')) this.i += 2;
    else if (t === 'str' || t === 'num' || t === 'tpl') this.i++;
    else if (t === 'id') this.skipEntity();
    else return;
    for (;;) {
      if (this.is('[') && !this.tok.nl) this.skipGroup();
      else if (this.is('is') && !this.tok.nl) { this.i++; this.skipType(); } else return;
    }
  }

  startsType(offset) {
    const { t, v } = this.at(offset);
    return t === 'id' || t === 'str' || t === 'num' || t === 'tpl' || (t === 'p' && '{[(<-'.includes(v));
  }

  // a.b.c<D>, typeof a.b, import("x").Y<Z>
  skipEntity() {
    if (this.is('typeof') && this.at(1).t === 'id') this.i++;
    this.i++;
    if (this.k[this.i - 1].v === 'import' && this.is('(')) this.skipGroup();
    for (;;) {
      if (this.is('.')) this.i += this.is('#', 1) ? 3 : 2;
      else if (this.is('<') && !this.tok.nl) this.skipAngles();
      else return;
    }
  }

  // ------------------------------------------------------------------ expressions and unknown statements

  // Stops at `;`, at a closing bracket, at a comma when asked, or where a line break ends the statement.
  skipExpression(stopAtComma) {
    const from = this.i;
    while (!this.done) {
      const { t, v, nl } = this.tok;
      if (t === 'p') {
        if (v === ';' || v === '}' || v === ')' || v === ']') return;
        if (v === ',' && stopAtComma) return;
      }
      if (nl && this.i > from && this.endsStatement(this.at(-1), this.tok)) return;
      if (t === 'p' && CLOSE[v]) this.skipGroup();
      else this.i++;
    }
  }

  endsStatement(before, next) {
    if (before.t === 'p' && !')]}'.includes(before.v)) return false;
    if (before.t === 'id' && ['new', 'typeof', 'in', 'of', 'instanceof', 'extends', 'await', 'void', 'delete'].includes(before.v)) return false;
    if (next.t === 'p') return next.v === '{' || next.v === '@' || next.v === '#';
    return !(next.t === 'tpl' || (next.t === 'id' && ['in', 'instanceof', 'as', 'satisfies'].includes(next.v)));
  }

  skipStatement() {
    const first = this.tok;
    if (first.t !== 'str' && BLOCK_STATEMENTS.has(first.v)) {
      for (;;) {
        while (!this.done && !this.is('{') && !this.is(';')) {
          if (this.is('(') || this.is('[')) this.skipGroup();
          else if (this.is('}')) return;
          else this.i++;
        }
        if (this.is(';')) { this.i++; return; }
        if (this.is('{')) this.skipGroup();
        if (!(this.is('else') || this.is('catch') || this.is('finally') || (first.v === 'do' && this.is('while')))) return;
      }
    }
    const from = this.i;
    this.skipExpression(false);
    if (this.i === from) this.i++;
  }

  // ------------------------------------------------------------------ statements

  statements(scope) {
    while (!this.done && !this.is('}')) {
      const before = this.i;
      this.statement(scope);
      if (this.i === before) this.i++;
    }
  }

  statement(scope) {
    if (this.eat(';')) return;
    if (this.is('@')) { this.decorator(); return; }
    if (this.is('import') && !this.is('(', 1) && !this.is('.', 1)) { this.importStatement(scope, false); return; }
    if (this.is('export')) { this.exportStatement(scope); return; }
    if (!this.declaration(scope, false, this.tok)) this.skipStatement();
  }

  decorator() {
    this.i++;
    if (this.is('(')) this.skipGroup();
    else { this.i++; while (this.is('.')) this.i += 2; }
    if (this.is('(')) this.skipGroup();
  }

  importStatement(scope, exported) {
    const add = (local, target) => {
      scope.imports.set(local, target);
      if (exported) scope.exports.set(local, { local });
    };
    this.i++;
    if (this.tok.t === 'str') { this.markModule(scope); this.i++; this.importAttributes(); return; }
    let typeOnly = false;
    if (this.is('type') && !this.is('from', 1) && !this.is(',', 1) && !this.is('=', 1)) { typeOnly = true; this.i++; }
    if (this.tok.t === 'id' && this.is('=', 1)) {
      const local = this.tok.v;
      this.i += 2;
      if (this.is('require') && this.is('(', 1)) {
        this.markModule(scope);
        add(local, { spec: this.at(2).v, name: '=', typeOnly });
        this.i += 4;
      } else add(local, { entity: this.entityName(), typeOnly });
      this.eat(';');
      return;
    }
    this.markModule(scope);
    const found = [];
    if (this.tok.t === 'id' && !this.is('from')) { found.push([this.tok.v, 'default', this.tok]); this.i++; this.eat(','); }
    if (this.is('*')) { found.push([this.at(2).v, '*', this.at(2)]); this.i += 3; }
    if (this.is('{')) for (const s of this.specifiers()) found.push([s.as, s.name, s.token, s.typeOnly]);
    this.eat('from');
    const spec = this.tok.v;
    this.i++;
    for (const [local, name, token, type] of found) add(local, { spec, name, typeOnly: typeOnly || Boolean(type), token });
    this.importAttributes();
  }

  importAttributes() {
    if ((this.is('with') || this.is('assert')) && this.is('{', 1)) { this.i++; this.skipGroup(); }
    this.eat(';');
  }

  markModule(scope) { if (!scope.parent) this.isModule = true; }

  entityName() {
    const names = [this.tok.v];
    this.i++;
    while (this.is('.')) { names.push(this.at(1).v); this.i += 2; }
    return names;
  }

  // { a, type b, c as d, "x-y" as z }
  specifiers() {
    const found = [];
    this.i++;
    while (!this.done && !this.eat('}')) {
      let typeOnly = false;
      const renamed = this.is('as', 1) && this.at(2).t === 'id' && !this.is('as', 2); // { type as x } imports something called "type"
      if (this.is('type') && (this.at(1).t === 'id' || this.at(1).t === 'str') && !renamed) {
        typeOnly = true;
        this.i++;
      }
      const token = this.tok;
      const name = token.v;
      this.i++;
      let as = name;
      if (this.is('as')) { as = this.at(1).v; this.i += 2; }
      found.push({ name, as, typeOnly, token });
      if (!this.eat(',') && !this.is('}')) this.i++;
    }
    return found;
  }

  exportStatement(scope) {
    const first = this.tok;
    this.i++;
    if (this.is('import')) { this.markModule(scope); this.importStatement(scope, true); return; }
    if (this.is('as') && this.is('namespace', 1)) { this.i += 3; this.eat(';'); return; } // a UMD global
    this.markModule(scope);
    let typeOnly = false;
    if (this.is('type') && (this.is('{', 1) || this.is('*', 1))) { typeOnly = true; this.i++; }
    if (this.is('=')) { this.exportValue(scope, 'export=', first); return; }
    if (this.is('default')) { this.exportDefault(scope, first); return; }
    if (this.is('*')) {
      scope.explicit = true;
      this.i++;
      let as = null;
      if (this.is('as')) { as = this.at(1).v; this.i += 2; }
      this.eat('from');
      const spec = this.tok.v;
      this.i++;
      if (as) scope.exports.set(as, { spec, name: '*', typeOnly });
      else scope.stars.push({ spec, typeOnly });
      this.importAttributes();
      return;
    }
    if (this.is('{')) {
      scope.explicit = true;
      const found = this.specifiers();
      if (this.is('from')) {
        const spec = this.at(1).v;
        this.i += 2;
        for (const s of found) scope.exports.set(s.as, { spec, name: s.name, typeOnly: typeOnly || s.typeOnly, token: s.token });
      } else for (const s of found) scope.exports.set(s.as, { local: s.name, typeOnly: typeOnly || s.typeOnly });
      this.importAttributes();
      return;
    }
    while (this.is('@')) this.decorator();
    if (!this.declaration(scope, true, first)) this.skipStatement();
  }

  // export = x;   export default x;
  exportValue(scope, name, first) {
    this.i++;
    scope.explicit = true;
    const from = this.i;
    if (this.tok.t === 'id') {
      const entity = this.entityName();
      if (this.is(';') || this.done || this.is('}') || this.tok.nl) { this.eat(';'); scope.exports.set(name, entity.length > 1 ? { entity } : { local: entity[0] }); return; }
      this.i = from;
    }
    const start = this.tok.start;
    this.skipExpression(false);
    const doc = first.doc;
    const decl = { kind: 'value', name, start, end: this.lastEnd, doc, exported: true };
    this.arrowSignature(decl, from);
    scope.exports.set(name, { decls: [decl] });
    this.eat(';');
  }

  exportDefault(scope, first) {
    const next = this.at(1);
    if (['function', 'class', 'abstract', 'interface', 'async', 'enum'].includes(next.v) && next.t === 'id' && !(next.v === 'async' && !this.is('function', 2))) {
      this.i++;
      const decl = this.declaration(scope, false, first, 'default');
      if (decl) {
        scope.exports.set('default', decl.name === 'default' ? { decls: [...(scope.exports.get('default')?.decls ?? []), decl] } : { local: decl.name });
        decl.onlyDefault = true;
        return;
      }
    }
    // Only `export =` and `export {}` style statements switch off implicit exports; `export default x` is one of them.
    this.exportValue(scope, 'default', first);
  }

  addDecl(scope, decl) {
    const list = scope.decls.get(decl.name);
    if (list) list.push(decl); else scope.decls.set(decl.name, [decl]);
    if (decl.exported) scope.exports.set(decl.name, { local: decl.name, own: true });
    return decl;
  }

  declaration(scope, exported, first, fallbackName = null) {
    const from = this.i;
    let ambient = scope.ambient;
    while (['declare', 'abstract', 'async'].includes(this.tok.v) && this.at(1).t === 'id' && !this.at(1).nl) {
      if (this.is('declare')) ambient = true;
      this.i++;
    }
    const start = first.start;
    const doc = first.doc ?? this.k[from]?.doc ?? null;
    const base = { start, doc, exported };
    const next = this.at(1);
    const word = this.tok.t === 'id' ? this.tok.v : '';
    if (word === 'function') return this.functionDeclaration(scope, base, fallbackName);
    if (word === 'class') return this.classLike(scope, { ...base, kind: 'class' }, fallbackName);
    if (word === 'interface' && next.t === 'id') return this.classLike(scope, { ...base, kind: 'interface' }, fallbackName);
    if (word === 'type' && next.t === 'id' && (this.is('=', 2) || this.is('<', 2))) return this.typeAlias(scope, base);
    if (word === 'enum' || (word === 'const' && this.is('enum', 1))) return this.enumDeclaration(scope, base);
    if (['const', 'let', 'var'].includes(word) && (next.t === 'id' || this.is('{', 1) || this.is('[', 1))) return this.variables(scope, base, word);
    if ((word === 'namespace' || word === 'module') && !next.nl && (next.t === 'id' || next.t === 'str')) return this.namespaceDeclaration(scope, base, ambient);
    if (word === 'global' && this.is('{', 1)) {
      const inner = this.newScope(scope, true);
      this.i += 2;
      this.statements(inner);
      this.eat('}');
      this.globals.push(inner);
      return inner;
    }
    this.i = from;
    return null;
  }

  functionDeclaration(scope, base, fallbackName) {
    this.i++;
    this.eat('*');
    let name = fallbackName;
    if (this.tok.t === 'id') { name = this.tok.v; this.i++; }
    if (!name) return null;
    const end = this.signature();
    this.eat(';');
    return this.addDecl(scope, { ...base, kind: 'function', name, end });
  }

  // <T>(params): type, then an optional body. Returns where the signature ends.
  signature() {
    if (this.is('<')) this.skipAngles();
    if (this.is('(')) this.skipGroup();
    if (this.eat(':')) this.skipType();
    const end = this.lastEnd;
    if (this.is('{')) this.skipGroup();
    return end;
  }

  classLike(scope, decl, fallbackName) {
    this.i++;
    decl.name = fallbackName;
    if (this.tok.t === 'id' && !this.is('extends') && !this.is('implements')) { decl.name = this.tok.v; this.i++; }
    if (this.is('<')) this.skipAngles();
    decl.heritage = [];
    if (this.eat('extends')) {
      do {
        const from = this.i;
        if (decl.kind === 'class' && !this.simpleBase()) { while (!this.done && !this.is('{') && !this.is('implements')) { if (this.is('(')) this.skipGroup(); else this.i++; } } else this.skipEntity();
        decl.heritage.push([from, this.i]);
      } while (this.eat(','));
    }
    if (this.eat('implements')) do this.skipType(); while (this.eat(','));
    decl.end = this.lastEnd;
    decl.members = this.is('{') ? this.members(decl.kind === 'class') : [];
    if (!decl.name) return null;
    return this.addDecl(scope, decl);
  }

  simpleBase() {
    let i = 0;
    if (this.at(i).t !== 'id') return false;
    for (i = 1; this.is('.', i); i += 2);
    return this.is('{', i) || this.is('<', i) || this.is('implements', i);
  }

  typeAlias(scope, base) {
    const name = this.at(1).v;
    this.i += 2;
    if (this.is('<')) this.skipAngles();
    this.eat('=');
    const from = this.i;
    this.skipType();
    const decl = { ...base, kind: 'type', name, end: this.lastEnd, type: [from, this.i] };
    this.eat(';');
    return this.addDecl(scope, decl);
  }

  enumDeclaration(scope, base) {
    this.eat('const');
    const name = this.at(1).v;
    this.i += 2;
    const end = this.lastEnd;
    const members = [];
    if (this.eat('{')) {
      while (!this.done && !this.eat('}')) {
        const first = this.tok;
        this.i++;
        if (this.eat('=')) this.skipExpression(true);
        members.push({ kind: 'enum member', name: first.v, start: first.start, end: this.lastEnd, doc: first.doc, static: true });
        if (!this.eat(',') && !this.is('}')) this.i++;
      }
    }
    return this.addDecl(scope, { ...base, kind: 'enum', name, end, members });
  }

  variables(scope, base, word) {
    this.i++;
    let decl = null;
    for (let first = true; first || this.eat(','); first = false) {
      const own = this.tok;
      if (this.is('{') || this.is('[')) {
        const from = this.i;
        this.skipGroup();
        const names = this.k.slice(from, this.i).filter((t, j, all) => t.t === 'id' && all[j + 1]?.v !== ':' && ['{', '[', ',', ':', '...'].includes(all[j - 1]?.v));
        for (const n of names) decl = this.addDecl(scope, { ...base, kind: word, name: n.v, start: n.start, end: n.end });
      } else if (own.t === 'id') {
        this.i++;
        this.eat('!');
        decl = { ...base, kind: word, name: own.v, start: first ? base.start : own.start, doc: first ? base.doc : own.doc };
        if (this.eat(':')) { const from = this.i; this.skipType(); decl.type = [from, this.i]; }
        decl.end = this.lastEnd;
      } else break;
      if (this.eat('=')) {
        const from = this.i;
        this.skipExpression(true);
        if (own.t === 'id' && !decl.type) this.initializer(decl, from);
      }
      if (own.t === 'id') this.addDecl(scope, decl);
    }
    this.eat(';');
    return decl ?? {};
  }

  // Keeps what a reader needs from `= value`: a short value, or the parameters of a function.
  initializer(decl, from) {
    decl.requires = this.requiredAt(from);
    if (this.arrowSignature(decl, from)) return;
    const end = this.lastEnd;
    if (end - this.k[from].start <= 80 && this.k[from].v !== 'function') decl.end = end;
  }

  // The module in `= require('./x')`, when nothing follows.
  requiredAt(from) {
    const [call, open, spec, close] = this.k.slice(from, from + 4);
    return this.i === from + 4 && call.v === 'require' && open.v === '(' && spec.t === 'str' && close.v === ')' ? spec.v : undefined;
  }

  arrowSignature(decl, from) {
    const until = this.i;
    this.i = from;
    this.eat('async');
    let end = 0;
    if (this.eat('function')) {
      this.eat('*');
      if (this.tok.t === 'id') this.i++;
      if (this.is('(')) { this.skipGroup(); if (this.eat(':')) this.skipType(); end = this.lastEnd; }
    } else {
      if (this.is('<')) this.skipAngles();
      if (this.is('(')) { this.skipGroup(); if (this.eat(':')) this.skipType(); } else if (this.tok.t === 'id') this.i++;
      if (this.is('=>')) end = this.tok.end;
    }
    this.i = until;
    if (!end || end > this.lastEnd) return false;
    decl.end = end;
    decl.callable = true;
    return true;
  }

  namespaceDeclaration(scope, base, ambient) {
    this.i++;
    if (this.tok.t === 'str') {
      const spec = this.tok.v;
      this.i++;
      const inner = this.newScope(scope, true);
      if (this.eat('{')) { this.statements(inner); this.eat('}'); } else { this.eat(';'); inner.anything = true; }
      this.ambientModules.push({ spec, scope: inner, start: base.start });
      return inner;
    }
    const names = this.entityName();
    let outer = scope;
    let decl;
    let result;
    for (const [index, name] of names.entries()) {
      const inner = this.newScope(outer, ambient);
      decl = { ...base, exported: index > 0 || base.exported, kind: 'namespace', name, end: this.lastEnd, scope: inner };
      this.addDecl(outer, decl);
      result ??= decl;
      outer = inner;
    }
    if (this.eat('{')) { this.statements(outer); this.eat('}'); }
    return result;
  }

  // ------------------------------------------------------------------ members

  // The cursor is on `{`. Members: { kind, name, start, end, doc, static, optional, hidden, type }
  members(isClass) {
    const found = [];
    this.i++;
    while (!this.done && !this.eat('}')) {
      if (this.eat(';') || this.eat(',')) continue;
      const before = this.i;
      const member = this.member(isClass);
      if (member) found.push(member);
      if (this.i === before) this.i++;
    }
    return found;
  }

  member(isClass) {
    const first = this.tok;
    while (this.is('@')) this.decorator();
    const m = { kind: 'property', name: '', start: this.tok.start, end: 0, doc: first.doc, static: false, optional: false, hidden: false };
    if ((this.is('+') || this.is('-')) && this.is('readonly', 1)) this.i++;
    while (this.tok.t === 'id' && MEMBER_MODIFIERS.has(this.tok.v) && this.isModifier()) {
      const { v } = this.tok;
      if (v === 'static') m.static = true;
      if (v === 'private') m.hidden = true;
      if (v === 'protected') m.protected = true;
      if (v === 'get' || v === 'set') m.accessor = v;
      this.i++;
    }
    if (m.static && this.is('{')) { this.skipGroup(); return null; }
    this.eat('*');
    if (this.eat('#')) m.hidden = true;

    if (this.is('(') || this.is('<')) m.kind = 'call';
    else if (!isClass && this.is('new') && (this.is('(', 1) || this.is('<', 1))) { m.kind = 'construct'; this.i++; } else if (this.is('[')) {
      if (this.at(1).t === 'id' && this.is(':', 2)) m.kind = 'index';
      else if (this.at(1).t === 'id' && this.is('in', 2)) m.kind = 'mapped';
      const start = this.tok.start;
      this.skipGroup();
      if (m.kind === 'property') m.name = this.text.slice(start, this.lastEnd);
      if (this.is('-') || this.is('+')) this.i++; // -? and +? of a mapped type
    } else if (this.tok.t === 'id' || this.tok.t === 'str' || this.tok.t === 'num') {
      m.name = this.tok.v;
      this.i++;
    } else return null;

    if (this.eat('?')) m.optional = true;
    this.eat('!');
    if (this.is('(') || this.is('<')) {
      if (isClass && m.name === 'constructor') m.kind = 'construct';
      else if (m.kind === 'property' && !m.accessor) m.kind = 'method';
      m.end = this.signature();
    } else {
      if (this.eat(':')) { const from = this.i; this.skipType(); m.type = [from, this.i]; }
      m.end = this.lastEnd;
      if (this.eat('=')) this.skipExpression(false);
    }
    return m;
  }

  isModifier() {
    const next = this.at(1);
    if (next.t === 'p') return next.v === '[' || next.v === '#' || next.v === '*' || (next.v === '{' && this.is('static'));
    return next.t !== 'eof' && !(next.nl && ['get', 'set', 'static', 'accessor'].includes(this.tok.v) && this.dts);
  }
}
