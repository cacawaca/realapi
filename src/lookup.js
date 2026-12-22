/**
 * Is a name there? The one place that decides it, for `show` as well as for `check`.
 *
 * Verdict: { state: 'found' | 'missing' | 'unknown', ... }
 *   found    symbol, and from (base type), instance (only on objects of a class), builtIn (of every object or function)
 *   missing  names: what exists instead
 *   unknown  reason, names
 */
import { builtinHas, builtinNames, isBuiltin, splitSpecifier } from './resolve.js';

const OBJECT = new Set(['constructor', 'hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable', 'toLocaleString', 'toString', 'valueOf', '__proto__']);
const FUNCTION = new Set(['apply', 'bind', 'call', 'length', 'name', 'prototype', 'arguments', 'caller', 'displayName']);
const TYPES = new Set(['interface', 'type']);

const found = (symbol, more) => ({ state: 'found', symbol, ...more });
const unknown = (reason, names = []) => ({ state: 'unknown', reason, names: [...names] });
const missing = (names) => ({ state: 'missing', names: [...names] });
const ofSymbol = (symbol, more) => (symbol.problem ? unknown(symbol.problem) : found(symbol, more));

/** Follows a path of names: an export, then members. Adds { path, scope } of the last name that was looked up. */
export function lookupPath(opened, parts) {
  let verdict = lookupExport(opened, parts[0]);
  let depth = 1;
  while (verdict.state === 'found' && depth < parts.length) {
    verdict = verdict.symbol ? lookupMember(opened, verdict.symbol, parts[depth], parts.slice(0, depth)) : unknown(`${parts.slice(0, depth).join('.')} is built into JavaScript`);
    depth++;
  }
  return { ...verdict, path: parts.slice(0, depth).join('.'), scope: parts.slice(0, depth - 1).join('.') };
}

/** An export by name. `asMember`: it is used as `module.name`, so what every object has counts too. */
export function lookupExport(opened, name, asMember = false) {
  const { graph, container } = opened;
  const { names, problems } = graph.exports(container);
  const whole = names.get('export=')?.();
  const symbol = names.get(name)?.() ?? (name === 'default' ? whole : null);
  if (symbol) return ofSymbol(symbol);
  if (name === 'default') return defaultOf(opened, names);
  if (asMember && OBJECT.has(name)) return found(null, { builtIn: true });
  if (whole) {
    // `export = x`: the table already holds what can be read of x, so only the gaps are of interest here.
    const inside = lookupMember(opened, whole, name, []);
    if (inside.state === 'unknown' || (asMember && inside.builtIn)) return { ...inside, names: [...names.keys()] };
  }
  if (problems.length) return unknown(problems[0], names.keys());
  const gap = untyped(opened, name);
  return gap ? unknown(gap, names.keys()) : missing(names.keys());
}

/** `symbol.name`, where symbol was reached by `path`. */
export function lookupMember(opened, symbol, name, path) {
  if (symbol.ns === opened.container) return lookupExport(opened, name, true); // the module itself, as a default import
  const { graph } = opened;
  const names = [];
  const problems = [];
  const space = graph.namespaceOf(symbol);
  if (space) {
    const table = graph.exports(space);
    const inner = table.names.get(name)?.();
    if (inner) return ofSymbol(inner);
    names.push(...table.names.keys());
    problems.push(...table.problems);
  }
  if (symbol.ns) {
    if (OBJECT.has(name)) return found(null, { builtIn: true });
    if (name === 'default') return unknown('whether a namespace has a default depends on the bundler or loader', names);
    return problems.length ? unknown(problems[0], names) : missing(names);
  }

  const kinds = new Set(symbol.decls.map(({ decl }) => decl.kind));
  const isClass = kinds.has('class');
  const { members, problems: more } = graph.members(symbol);
  const isValue = isClass || [...kinds].some((k) => !TYPES.has(k));
  // Next to a class or interface, only static members belong to the name itself.
  const staticOnly = isClass || (isValue && kinds.has('interface'));
  const hits = members.filter(({ member }) => member.name === name);
  if (hits.length) {
    return found({ name, decls: hits.map(({ member, mod, scope }) => ({ mod, scope, decl: member })) }, {
      from: hits[0].from, instance: staticOnly && !hits.some(({ member }) => member.static), typeOnly: !isValue,
    });
  }
  const callable = isClass || kinds.has('function') || kinds.has('method') || members.some(({ member }) => member.kind === 'call' || member.kind === 'construct');
  if (OBJECT.has(name) || (callable && FUNCTION.has(name))) return found(null, { builtIn: true });

  names.push(...members.filter(({ member }) => member.name && !member.hidden).map(({ member }) => member.name));
  problems.push(...more);
  const shown = path.join('.') || symbol.name;
  if (symbol.decls.some(({ mod }) => mod.js)) problems.push(`${shown} is JavaScript without types; properties can be added to it anywhere`);
  if (members.some(({ member }) => member.kind === 'index' || member.kind === 'mapped')) problems.push(`${shown} accepts any key`);
  if (!names.length && !callable && !problems.length) problems.push(`${shown} has no members that can be read`);
  if (isBuiltin(opened.name) && builtinHas(opened.name, ...path.filter((p) => p !== 'default'), name)) problems.unshift('this Node has it, the types do not mention it');
  return problems.length ? unknown(problems[0], names) : missing(names);
}

/** The same for a Node module when @types/node is not installed: only names are known, from the Node that runs. */
export function lookupRuntime(spec, parts) {
  const names = builtinNames(spec);
  if (!names) return { ...unknown(`the names in "${spec}" depend on the system, and @types/node is not installed`), path: parts[0], scope: '' };
  const path = parts.join('.');
  const inside = parts.filter((p, i) => i || p !== 'default');
  if (!inside.length || builtinHas(spec, ...inside)) return { ...found(null, { runtime: true }), path, scope: '' };
  if (parts.length === 1) return { ...(names.includes(parts[0]) ? found(null, { runtime: true }) : missing(names)), path, scope: '' };
  return { ...unknown('members can be read only with @types/node, which is not installed'), path, scope: parts.slice(0, -1).join('.') };
}

// Node, bundlers and TypeScript give CommonJS a default import: the whole module. An ES module needs a real one.
function defaultOf(opened, names) {
  const whole = { name: 'default', decls: [], ns: opened.container };
  if (isBuiltin(opened.name)) return found(whole);
  const js = opened.types ? javascript(opened) : { ...opened.graph.exports(opened.container), esm: opened.container[0].mod.isModule };
  if (!js) return unknown('no default in the types, and there is no JavaScript to compare with', names.keys());
  if (!js.esm || js.names.has('default')) return found(whole);
  return js.problems.length ? unknown(js.problems[0], names.keys()) : missing(names.keys());
}

// Types can lag behind the code. When the JavaScript has the name, it is not made up.
function untyped(opened, name) {
  if (isBuiltin(opened.name)) return builtinHas(opened.name, name) ? 'this Node has it, the types do not mention it' : null;
  if (!opened.types) return null;
  const js = javascript(opened);
  if (js?.names.has(name)) return 'the JavaScript exports it, the types do not mention it';
  return js?.problems.length && opened.typesPkg !== opened.pkg ? `the types come from ${opened.typesPkg.name}, and the JavaScript cannot be read completely: ${js.problems[0]}` : null;
}

function javascript(opened) {
  const { graph, pkg, name, cwd } = opened;
  if (opened.javascript === undefined) {
    const file = graph.resolver.jsEntry(pkg, splitSpecifier(name)[1], cwd);
    const js = file && graph.module({ file, pkg, types: false });
    opened.javascript = js && !js.problem ? { ...graph.exports(js.container), esm: js.container[0].mod.isModule } : null;
  }
  return opened.javascript;
}
