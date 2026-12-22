/**
 * Follows names through re-exports, imports, namespaces and base types until it reaches the declarations.
 * What cannot be followed is recorded as a problem with its file, never filled in.
 *
 * Container: [{ mod, scope }], the merged scopes of a module or namespace.
 * Symbol:    { name, decls: [{ mod, decl, scope }], ns?: Container, problem?, typeOnly? }
 */
import { dirname } from 'node:path';
import { parseModule, Parser } from './parse.js';
import { jsExports } from './js.js';
import { isBuiltin, readText, splitSpecifier } from './resolve.js';

const MAX_FILES = 4000;
const LINKS = /(?:\bfrom|\bimport|\brequire\s*\()\s*\(?\s*(["'])([^"'\n]+)\1/g;
const REFERENCES = /^\s*\/\/\/\s*<reference\s+path\s*=\s*(["'])([^"'\n]+)\1/gm;

export class Graph {
  constructor(resolver) {
    this.resolver = resolver;
    this.texts = new Map();
    this.modules = new Map();  // file -> module
    this.programs = new Map(); // entry file -> { ambient: Map<spec, Container>, globals: Container }
    this.augments = new Map(); // file -> Container
    this.sides = new Set();
    this.tables = new Map();   // scope -> exports table
  }

  read(file) {
    if (!this.texts.has(file)) this.texts.set(file, readText(file));
    return this.texts.get(file);
  }

  load(file, pkg) {
    if (!this.modules.has(file)) {
      const mod = parseModule(this.read(file), file);
      mod.pkg = pkg;
      if (!/\.[cm]?tsx?$/i.test(file)) mod.js = jsExports(mod);
      this.modules.set(file, mod);
    }
    return this.modules.get(file);
  }

  /** Finds `declare module` and `declare global` blocks in the files of one package that an entry reaches. */
  program(entryFile, pkg) {
    const known = this.programs.get(entryFile);
    if (known) return known;
    const program = { ambient: new Map(), globals: [] };
    this.programs.set(entryFile, program);
    const queue = [entryFile];
    const seen = new Set(queue);
    while (queue.length && seen.size < MAX_FILES) {
      const file = queue.shift();
      let text;
      try { text = this.read(file); } catch { continue; }
      const specs = [];
      for (const m of text.matchAll(REFERENCES)) specs.push(/^\.\.?\//.test(m[2]) ? m[2] : `./${m[2]}`);
      for (const m of text.matchAll(LINKS)) if (m[2].startsWith('.')) specs.push(m[2]);
      for (const spec of specs) {
        const next = this.resolver.from(file, pkg, spec);
        if (next.file && next.types && next.pkg === pkg && !seen.has(next.file)) { seen.add(next.file); queue.push(next.file); }
      }
      if (!/\b(?:module\s*["']|global\b)/.test(text) && file !== entryFile) continue;
      const mod = this.load(file, pkg);
      for (const scope of mod.globals) program.globals.push({ mod, scope });
      if (!mod.isModule) program.globals.push({ mod, scope: mod.scope });
      for (const { spec, scope } of mod.ambientModules) {
        const target = spec.startsWith('.') ? this.resolver.from(file, pkg, spec) : null;
        if (target?.file) push(this.augments, target.file, { mod, scope });
        else push(program.ambient, spec, { mod, scope });
      }
    }
    return program;
  }

  /** The exports behind an import specifier: { container, file, pkg, types } or { problem }. */
  module(resolved, spec = null) {
    if (resolved.problem) return resolved;
    const { file, pkg } = resolved;
    // Files of the same package were already searched when its entry was opened.
    const program = resolved.types && spec ? this.program(file, pkg) : null;
    let mod;
    try { mod = this.load(file, pkg); } catch (error) { return { problem: `cannot read ${file}: ${error.message}` }; }
    // With `export = _`, a `declare module` for this file adds to the namespace `_` instead; see namespaceOf.
    const added = mod.scope.exports.has('export=') ? [] : this.augments.get(file) ?? [];
    const named = (spec && program?.ambient.get(spec)) ?? [];
    const own = named.length && !mod.isModule ? [] : [{ mod, scope: mod.scope }]; // a script only holds `declare module "x"`
    const container = merge([...own, ...added, ...named]);
    return { ...resolved, container };
  }

  from(mod, spec) {
    const ambient = this.ambient(mod, spec);
    if (ambient) return ambient;
    if (isBuiltin(spec)) return this.builtin(spec, dirname(mod.file)) ?? { problem: `Node module "${spec}": @types/node is not installed` };
    return this.module(this.resolver.from(mod.file, mod.pkg, spec), spec.startsWith('.') ? null : spec);
  }

  // A module declared by name in a file the program has already read.
  ambient(mod, spec) {
    for (const program of this.programs.values()) {
      const container = program.ambient.get(spec);
      if (container?.[0].mod.pkg === mod.pkg && !container[0].mod.isModule) return { container, file: container[0].mod.file, pkg: mod.pkg, types: true };
    }
    return null;
  }

  /** Types of a Node module such as fs, from the installed @types/node. */
  builtin(spec, from) {
    const pkg = this.resolver.find('@types/node', from);
    const entry = pkg && this.resolver.typesEntry(pkg, '.', from);
    if (!entry) return null;
    const { ambient } = this.program(entry, pkg);
    const container = ambient.get(spec) ?? ambient.get(spec.replace(/^node:/, '')) ?? ambient.get(`node:${spec}`);
    return container ? { container, file: container[0].mod.file, pkg, types: true } : null;
  }

  // ------------------------------------------------------------------ exports

  /** Map of exported name -> function that returns the Symbol; plus the problems met on the way. */
  exports(container) {
    const key = container[0]?.scope;
    if (!key) return { names: new Map(), problems: [] };
    const known = this.tables.get(key);
    if (known) return known;
    const table = { names: new Map(), problems: [] };
    this.tables.set(key, table); // also ends cycles of `export *`
    const add = (name, resolve) => { if (!table.names.has(name)) table.names.set(name, once(resolve)); };

    for (const { mod, scope } of container) {
      if (scope.anything) table.problems.push(`${mod.file}: the module is declared without contents`);
      if (mod.js && scope === mod.scope) this.addJavaScript(mod, add, table);
      for (const [name, target] of scope.exports) add(name, () => this.target(mod, scope, target, name, container));
      if (scope.ambient && !scope.explicit) for (const [name, decls] of scope.decls) if (!decls.every((d) => d.onlyDefault)) add(name, () => this.local(container, name));
    }
    const equals = table.names.get('export=');
    if (equals) {
      const symbol = equals();
      for (const [name, resolve] of this.staticSide(symbol, table.problems)) add(name, resolve);
    }
    for (const { mod, scope } of container) for (const { spec } of scope.stars) this.addStar(mod, spec, add, table);
    return table;
  }

  addStar(mod, spec, add, table) {
    const target = this.from(mod, spec);
    if (target.problem) { table.problems.push(`${mod.file}: export * from "${spec}": ${target.problem}`); return; }
    const inner = this.exports(target.container);
    for (const [name, resolve] of inner.names) if (name !== 'default' && name !== 'export=') add(name, resolve);
    for (const p of inner.problems) if (!table.problems.includes(p)) table.problems.push(p);
  }

  addJavaScript(mod, add, table) {
    const { names, stars, problems, whole } = mod.js;
    const follow = (name, decl) => {
      const module = decl.requires && this.from(mod, decl.requires);
      if (!module?.container) return { name, decls: [{ mod, decl, scope: mod.scope }] };
      return this.exports(module.container).names.get('export=')?.() ?? { name, decls: [], ns: module.container };
    };
    for (const [name, decl] of names) add(name, () => follow(name, decl));
    if (whole) add('export=', () => ({ name: 'export=', decls: [{ mod, decl: whole, scope: mod.scope }] }));
    for (const spec of stars) this.addStar(mod, spec, add, table);
    for (const p of problems) table.problems.push(`${mod.file}: ${p}`);
  }

  // What can be reached as a property of `export = x`: members of its namespace, static members, or properties of its type.
  staticSide(symbol, problems) {
    const names = new Map();
    const space = this.namespaceOf(symbol);
    if (space) for (const [name, resolve] of this.exports(space).names) names.set(name, resolve);
    if (symbol.decls.some(({ decl }) => ['const', 'let', 'var', 'class'].includes(decl.kind))) {
      const { members, problems: found } = this.members(symbol);
      const isClass = symbol.decls.some(({ decl }) => decl.kind === 'class');
      const properties = new Map(); // name -> declarations, several for overloads
      for (const { member, mod, scope } of members) {
        if (!member.name || member.hidden || member.kind === 'construct' || (isClass && !member.static)) continue;
        if (!properties.has(member.name)) properties.set(member.name, []);
        properties.get(member.name).push({ mod, scope, decl: member });
      }
      for (const [name, decls] of properties) {
        const sameName = names.get(name)?.(); // a type in the namespace and a value with one name
        const isType = sameName && !sameName.ns && sameName.decls.every(({ decl }) => decl.kind === 'type' || decl.kind === 'interface');
        if (!sameName || isType) names.set(name, () => ({ name, decls: [...decls, ...(sameName?.decls ?? [])] }));
      }
      problems.push(...found);
    }
    return names;
  }

  /** Symbol for one exported name, or null. */
  exported(container, name) {
    const { names } = this.exports(container);
    return names.get(name)?.() ?? (name === 'default' ? names.get('export=')?.() : null) ?? null;
  }

  target(mod, scope, target, name, container = [{ mod, scope }]) {
    const mark = (symbol) => (target.typeOnly && symbol ? { ...symbol, typeOnly: true } : symbol);
    if (target.decls) return { name, decls: target.decls.map((decl) => ({ mod, scope, decl })) };
    if (target.own && scope.explicit) {
      const symbol = this.local(container, target.local);
      return { name, decls: symbol.decls.filter(({ decl }) => decl.exported) };
    }
    if (target.local) return mark(this.local(container, target.local) ?? this.global(target.local)) ?? missing(name, `${mod.file}: "${target.local}" is exported but not declared there`);
    if (target.entity) return this.entity({ mod, scope, container }, target.entity) ?? missing(name, `${mod.file}: cannot follow ${target.entity.join('.')}`);
    const module = this.from(mod, target.spec);
    if (module.problem) return missing(name, `${mod.file}: ${target.name} from "${target.spec}": ${module.problem}`);
    if (target.name === '*') return mark({ name, decls: [], ns: module.container });
    if (target.name === '=') return mark(this.exports(module.container).names.get('export=')?.() ?? { name, decls: [], ns: module.container });
    const found = this.exported(module.container, target.name);
    if (found) return mark(found);
    const { problems } = this.exports(module.container);
    return missing(name, `${mod.file}: "${target.spec}" has no "${target.name}"${problems.length ? ` (${problems[0]})` : ''}`);
  }

  // ------------------------------------------------------------------ names inside a file

  /** A name as seen inside a container: its own declarations and imports, then the scopes around it. */
  local(container, name, depth = 0) {
    if (depth > 40) return null;
    const decls = [];
    container = distinct(container.flatMap((c) => c.scope.merged ?? [c]));
    for (const { mod, scope } of container) for (const decl of scope.decls.get(name) ?? []) decls.push({ mod, scope, decl });
    for (const { mod, scope } of container) {
      const target = scope.imports.get(name);
      if (!target || decls.length) continue;
      const guard = (this.following ??= new Set());
      if (guard.has(target)) return null; // import a = a
      guard.add(target);
      try { return this.target(mod, target.entity ? scope.parent ?? scope : scope, target, name); } finally { guard.delete(target); }
    }
    if (decls.length) return { name, decls };
    // A merged namespace sees what its other blocks export.
    const table = container.length > 1 || container[0]?.scope.exports.has(name) ? this.tables.get(container[0]?.scope) : null;
    const merged = table?.names.get(name);
    if (merged && !container.some(({ scope }) => scope.exports.get(name)?.local === name)) return merged();
    const outer = container.filter(({ scope }) => scope.parent).map(({ mod, scope }) => ({ mod, scope: scope.parent }));
    return outer.length ? this.local(distinct(outer), name, depth + 1) : null;
  }

  global(name) {
    for (const { globals } of this.programs.values()) {
      const decls = globals.flatMap(({ mod, scope }) => (scope.decls.get(name) ?? []).map((decl) => ({ mod, scope, decl })));
      if (decls.length) return { name, decls };
    }
    return null;
  }

  /** a.b.c as written at a place in a file */
  entity(place, names) {
    if (names[0] === 'globalThis' && names.length > 1) return this.follow(this.global(names[1]), names.slice(2));
    return this.follow(this.local(place.container ?? [place], names[0]) ?? this.global(names[0]), names.slice(1));
  }

  follow(symbol, names) {
    for (const name of names) {
      const space = symbol && this.namespaceOf(symbol);
      symbol = space && this.exported(space, name);
    }
    return symbol ?? null;
  }

  namespaceOf(symbol) {
    if (symbol.ns) return symbol.ns;
    const spaces = symbol.decls.filter(({ decl }) => decl.kind === 'namespace').map(({ mod, decl }) => ({ mod, scope: decl.scope }));
    if (!spaces.length) return null;
    const { mod } = spaces[0];
    const whole = mod.scope.exports.get('export=')?.local;
    if (whole && mod.scope.decls.get(whole)?.some((d) => d.scope === spaces[0].scope)) spaces.push(...(this.augments.get(mod.file) ?? []));
    return merge(spaces);
  }

  // ------------------------------------------------------------------ members

  /**
   * Members of a class, interface, enum, type literal or typed variable, including inherited ones.
   * @returns {{ members: [{ member, mod, scope, from }], problems: string[] }}  `from` names the base type
   */
  members(symbol, from = null, seen = new Set()) {
    const out = { members: [], problems: [] };
    if (symbol.problem) { out.problems.push(symbol.problem); return out; }
    const heritage = [];
    // `interface X {}` with `const X: XConstructor`: what the constant offers is the static side.
    // Such a constant is remembered in `sides`, since its type may lead back to the same name.
    const instance = symbol.decls.some(({ decl }) => decl.kind === 'interface' || decl.kind === 'class');
    for (const { mod, scope, decl } of symbol.decls) {
      if (seen.has(decl)) continue;
      seen.add(decl);
      if (decl.members) for (const member of decl.members) this.addMember(out, { member, mod, scope, from });
      if (instance && ['const', 'let', 'var'].includes(decl.kind)) {
        if (this.sides.has(decl)) continue;
        this.sides.add(decl);
        const consts = new Set([...seen].filter((d) => d !== decl && d.kind !== 'interface' && d.kind !== 'class'));
        const side = this.members({ name: decl.name, decls: [{ mod, scope, decl }] }, from, consts);
        for (const entry of side.members) if (!entry.member.static) out.members.push({ ...entry, member: { ...entry.member, static: true } });
        this.sides.delete(decl);
      } else if (decl.type) this.typeMembers({ mod, scope }, decl.type, from, seen, out);
      else if (['const', 'let', 'var', 'value', 'property'].includes(decl.kind)) out.problems.push(`${mod.file}:${mod.lineAt(decl.start)}: ${decl.name} has no written type`);
      for (const range of decl.heritage ?? []) heritage.push([{ mod, scope }, range]);
    }
    // Own members first, so that they hide inherited ones.
    for (const [place, range] of heritage) this.typeMembers(place, range, null, seen, out, true);
    return out;
  }

  addMember(out, entry) {
    const { member, mod } = entry;
    if (member.kind === 'mapped') { out.problems.push(`${mod.file}:${mod.lineAt(member.start)}: keys are computed: ${brief(mod, member)}`); return; }
    const inherited = out.members.some((m) => m.member.name === member.name && m.member.kind === member.kind && m.member.static === member.static && m.from !== entry.from);
    if (!inherited) out.members.push(entry);
  }

  // Members of the type written between two tokens. Follows names, `&` and literals; everything else is a problem.
  typeMembers(place, [start, end], from, seen, out, inherited = false) {
    const { mod } = place;
    const tokens = mod.tokens.slice(start, end);
    const giveUp = () => { out.problems.push(`${mod.file}:${mod.lineAt(tokens[0]?.start ?? 0)}: not expanded: ${squash(mod.text.slice(tokens[0]?.start, tokens.at(-1)?.end))}`); };
    const parts = splitTop(tokens, '&');
    if (!tokens.length || !parts || splitTop(tokens, '|').length > 1) { giveUp(); return; }
    if (parts.length > 1) {
      let at = start;
      for (const part of parts) { if (part.length) this.typeMembers(place, [at, at + part.length], from, seen, out, inherited); at += part.length + 1; }
      return;
    }
    if (tokens[0].v === '{' && tokens[0].t === 'p') {
      for (const member of literalMembers(mod, start)) this.addMember(out, { member, mod, scope: place.scope, from });
      return;
    }
    let i = 0;
    const query = tokens[0].v === 'typeof' && tokens[0].t === 'id' ? ++i : 0;
    let symbol = null;
    const names = [];
    if (tokens[i]?.v === 'import' && tokens[i + 1]?.v === '(') {
      const module = this.from(mod, tokens[i + 2].v);
      if (module.problem) { out.problems.push(`${mod.file}: ${module.problem}`); return; }
      i += 4;
      while (tokens[i]?.v === '.') { names.push(tokens[i + 1].v); i += 2; }
      symbol = names.length ? this.exported(module.container, names[0]) : { name: 'module', decls: [], ns: module.container };
      for (const name of names.slice(1)) { const space = symbol && this.namespaceOf(symbol); symbol = space && this.exported(space, name); }
    } else if (tokens[i]?.t === 'id') {
      names.push(tokens[i].v);
      i++;
      while (tokens[i]?.v === '.') { names.push(tokens[i + 1].v); i += 2; }
      symbol = this.entity(place, names);
    }
    const rest = tokens.slice(i);
    const plain = !rest.length || (rest[0].v === '<' && closesAtEnd(rest));
    if (!plain || !names.length && !symbol) { giveUp(); return; }
    if (!symbol) {
      out.problems.push(`${mod.file}:${mod.lineAt(tokens[0].start)}: ${inherited ? 'also inherits from' : 'not expanded:'} ${squash(mod.text.slice(tokens[0].start, tokens.at(-1).end))}`);
      return;
    }
    const label = inherited ? names.join('.') || symbol.name : from;
    if (query && symbol.decls.some(({ decl }) => decl.kind === 'class' || decl.kind === 'function')) { giveUp(); return; }
    if (symbol.ns) { out.ns ??= symbol.ns; return; }
    const inner = this.members(symbol, label, seen);
    for (const entry of inner.members) this.addMember(out, { ...entry, from: entry.from ?? label });
    for (const p of inner.problems) if (!out.problems.includes(p)) out.problems.push(p);
  }
}

const missing = (name, problem) => ({ name, decls: [], problem });
const push = (map, key, value) => { if (map.has(key)) { if (!map.get(key).some((v) => v.scope === value.scope)) map.get(key).push(value); } else map.set(key, [value]); };
// Blocks of one module or namespace see each other's names.
const merge = (container) => { if (container.length > 1) for (const { scope } of container) scope.merged = container; return container; };
const distinct = (container) => container.filter((c, i) => container.findIndex((d) => d.scope === c.scope) === i);
const once = (make) => { let value; let ready = false; return () => { if (!ready) { value = make(); ready = true; } return value; }; };
export const squash = (text) => text.replace(/\/\*[^]*?\*\//g, '').replace(/\s+/g, ' ').trim();
const brief = (mod, { start, end }) => squash(mod.text.slice(start, end)).slice(0, 100);

const literals = new WeakMap(); // module -> Map<token index, members>
function literalMembers(mod, start) {
  if (!literals.has(mod)) literals.set(mod, new Map());
  const known = literals.get(mod);
  if (!known.has(start)) {
    const parser = new Parser(mod.text, mod.tokens, mod.dts);
    parser.i = start;
    known.set(start, parser.members(false));
  }
  return known.get(start);
}

// Splits tokens at an operator outside of brackets. Arrow functions and conditional types are not split.
function splitTop(tokens, operator) {
  const parts = [[]];
  let depth = 0;
  for (const token of tokens) {
    if (token.t === 'p') {
      if ('([{<'.includes(token.v)) depth++;
      else if (')]}>'.includes(token.v)) depth--;
      else if (depth === 0 && (token.v === '=>' || token.v === '?')) return [tokens, tokens];
      else if (depth === 0 && token.v === operator) { parts.push([]); continue; }
    }
    parts.at(-1).push(token);
  }
  return parts;
}

function closesAtEnd(tokens) {
  let depth = 0;
  return tokens.every((token, i) => {
    if (token.t === 'p' && '([{<'.includes(token.v)) depth++;
    else if (token.t === 'p' && ')]}>'.includes(token.v)) depth--;
    return depth > 0 || i === tokens.length - 1;
  });
}
