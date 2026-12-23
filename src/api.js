/**
 * One interface for npm and Python packages. Both sides produce the same shapes:
 *
 * Item   { name, kind, signature, file, line, doc, deprecated, typeOnly, more, problem }
 * Detail { name, kind, decls: [{ signature, file, line }], doc, deprecated, members: Item[], problems: string[] }
 */
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Graph } from './graph.js';
import { lookupPath, lookupRuntime } from './lookup.js';
import { nearest, rank } from './match.js';
import { askPython } from './python.js';
import { builtinNames, isBuiltin, Resolver, splitSpecifier } from './resolve.js';

const LANGS = new Set(['js', 'py']);

export class NotFound extends Error {}

/** Splits `py:requests` / `npm:zod` into language and name. */
function target(spec, lang) {
  const match = /^(py|pypi|python|npm|js):(.+)$/.exec(spec);
  const language = match ? (match[1].startsWith('py') ? 'py' : 'js') : lang;
  if (language && !LANGS.has(language)) throw new NotFound(`Unknown language "${language}": use js or py.`);
  return { language, name: match ? match[2] : spec };
}

/** Opens an installed npm package: { package, version, container, graph, ... }. Throws NotFound. */
export function openJs(spec, cwd, graph = new Graph(new Resolver())) {
  const { resolver } = graph;
  if (isBuiltin(spec)) {
    const found = graph.builtin(spec, cwd);
    if (!found) {
      const names = builtinNames(spec);
      if (!names) throw Object.assign(new NotFound(`"${spec}" is part of Node.js; reading it needs @types/node, which is not installed here.`), { builtin: spec });
      throw Object.assign(new NotFound(`Signatures of "${spec}" need @types/node, which is not installed here. Names in Node.js ${process.version}: ${names.filter((n) => !(n in Function.prototype) && !/^(?:_|default$|prototype$)/.test(n)).join(', ')}`), { names, builtin: spec });
    }
    const running = process.versions.node;
    return {
      warning: major(running) === major(found.pkg.version) ? null : `The types describe Node ${found.pkg.version}; the Node running here is ${running}.`,
      language: 'js', name: spec, version: `types ${found.pkg.version}`, source: `@types/node ${found.pkg.version}`, root: found.pkg.root, ...found, graph, entryPoints: [],
    };
  }
  const parts = splitSpecifier(spec);
  if (!parts) throw Object.assign(new NotFound(`"${spec}" is not a package name.`), { notAName: true });
  const [name, sub] = parts;
  const typesName = `@types/${name.replace(/^@/, '').replace('/', '__')}`;
  const real = resolver.find(name, cwd);
  const pkg = real ?? resolver.find(typesName, cwd);
  if (!pkg) {
    const pnp = existsSync(resolve(cwd, '.pnp.cjs')) ? ' This project uses Yarn Plug\'n\'Play, which realapi cannot read.' : '';
    throw Object.assign(new NotFound(`"${name}" is not installed: no node_modules/${name} in ${cwd} or the folders above it.${pnp}`), { notInstalled: true });
  }
  const entry = resolver.entry(pkg, sub, cwd);
  const opened = graph.module(entry, spec);
  if (opened.problem) {
    const others = resolver.entryPoints(pkg);
    throw Object.assign(new NotFound(`${pkg.name} ${pkg.version} is installed, but ${opened.problem.replace(`${pkg.name} ${pkg.version} has`, 'has')}.${others.length ? ` Entry points: ${others.slice(0, 20).join(', ')}` : ''}`), { missingEntry: entry.missing, entryPoints: others });
  }
  const separate = opened.pkg !== pkg;
  return {
    language: 'js', name: spec, version: real ? pkg.version : `types ${pkg.version}`, cwd, root: opened.pkg.root, graph, ...opened, pkg, typesPkg: opened.pkg,
    source: !opened.types ? 'JavaScript source, no types' : separate || !real ? `${opened.pkg.name} ${opened.pkg.version}` : 'its own types',
    warning: !real ? `Only the types are installed; the package "${name}" itself is not.`
      : separate && major(opened.pkg.version) !== major(pkg.version) ? `The types are for version ${opened.pkg.version}, the installed package is ${pkg.version}. They may differ.` : null,
    entryPoints: resolver.entryPoints(pkg),
  };
}

const major = (version) => version.split('.').slice(0, version.startsWith('0.') ? 2 : 1).join('.');

// ------------------------------------------------------------------ describing JavaScript symbols

const TAG = /^\s*@/;
/** JSDoc without decoration; also says whether it is marked @deprecated. */
export function readDoc(raw) {
  if (!raw) return { doc: '', deprecated: false };
  const lines = raw.replace(/^\/\*\*+/, '').replace(/\*+\/$/, '').split('\n').map((l) => l.replace(/^\s*\* ?/, '').trimEnd());
  return { doc: lines.join('\n').trim(), deprecated: lines.some((l) => /^\s*@deprecated\b/.test(l)) };
}

/** First sentence, for lists. */
export function summary(doc) {
  const text = [];
  // MkDocs boxes such as `!!! note` come before the real first sentence.
  for (const line of (doc ?? '').replace(/^!!!.*\n(?:[ \t]+.*\n|\s*\n)*/, '').split('\n')) {
    if (TAG.test(line) || (!line.trim() && text.length)) break;
    if (line.trim()) text.push(line.trim());
  }
  const all = text.join(' ').replace(/\{@link\s+([^}|]+)[^}]*\}/g, '$1');
  const end = /[.!?](?=\s+[\p{Lu}(`])/u.exec(all);
  return end ? all.slice(0, end.index + 1) : all;
}

function place(mod, thing) {
  // The line of the name, not of a decorator or an earlier declarator.
  return { file: mod.file, line: mod.lineAt(thing.start) };
}

function describe(name, symbol) {
  if (symbol.ns) return { name, kind: 'namespace', decls: [{ signature: `all exports of ${name}`, file: symbol.ns[0].mod.file, line: 1 }], doc: '', deprecated: false, typeOnly: Boolean(symbol.typeOnly) };
  if (!symbol.decls.length) return { name, kind: 'unknown', decls: [], doc: '', deprecated: false, problem: symbol.problem ?? 'could not be followed' };
  const kinds = [...new Set(symbol.decls.map(({ decl }) => decl.kind))];
  const kind = ['class', 'function', 'enum', 'const', 'let', 'var', 'method', 'property', 'value', 'namespace', 'interface', 'type'].find((k) => kinds.includes(k)) ?? kinds[0];
  const docs = symbol.decls.map(({ mod, decl }) => readDoc(decl.doc && mod.text.slice(decl.doc.start, decl.doc.end)));
  const functions = docs.filter((_, i) => symbol.decls[i].decl.kind === kind);
  return {
    name, kind,
    decls: symbol.decls.map(({ mod, decl }) => ({ kind: decl.kind, signature: clean(mod.text.slice(decl.start, decl.end), decl), ...place(mod, decl) })),
    doc: docs.find((d) => d.doc)?.doc ?? '',
    // One deprecated overload does not make the function deprecated.
    deprecated: functions.length > 0 && functions.every((d) => d.deprecated),
    typeOnly: Boolean(symbol.typeOnly) || kinds.every((k) => k === 'interface' || k === 'type'),
    problem: symbol.problem,
  };
}

function clean(text, decl) {
  const body = squashOutsideStrings(text).replace(/^(?:(?:export|declare|default)\s+)+/, '');
  if (decl.kind === 'namespace') return `namespace ${decl.name}`;
  if ((decl.kind === 'const' || decl.kind === 'let' || decl.kind === 'var') && !/^(?:const|let|var)\b/.test(body)) return `${decl.kind} ${body}`;
  return body;
}

// Comments go and white space shrinks, but string literals in types stay as they are.
function squashOutsideStrings(text) {
  return text.replace(/("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\/\*[^]*?\*\/|\/\/[^\n]*/g, (all, string) => string ?? ' ')
    .replace(/("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|((?<=[([])\s+|,?\s+(?=[)\]]))|\s+/g, (all, string, tight) => string ?? (tight ? '' : ' ')).trim();
}

const toItem = (detail) => ({
  name: detail.name, kind: detail.kind, signature: detail.decls.find((d) => d.kind === detail.kind)?.signature ?? detail.decls[0]?.signature ?? '', file: detail.decls[0]?.file, line: detail.decls[0]?.line,
  doc: summary(detail.doc), deprecated: Boolean(detail.deprecated), typeOnly: Boolean(detail.typeOnly), more: Math.max(0, detail.decls.filter((d) => d.kind === detail.kind).length - 1), problem: detail.problem, condition: detail.condition,
});

function memberItem({ member, mod, from }) {
  const { doc, deprecated } = readDoc(member.doc && mod.text.slice(member.doc.start, member.doc.end));
  return { name: member.name || `(${member.kind})`, kind: member.kind, signature: squashOutsideStrings(mod.text.slice(member.start, member.end)), ...place(mod, member), doc: summary(doc), fullDoc: doc, deprecated, static: member.static, protected: member.protected, from };
}

function jsItems(opened) {
  const { names, problems } = opened.graph.exports(opened.container);
  const items = [...names].map(([name, resolveName]) => toItem(describe(name, resolveName())));
  return { items, problems };
}

// ------------------------------------------------------------------ list

/** What a package exports. */
export function list(spec, { cwd = process.cwd(), lang, python } = {}) {
  const { language, name } = target(spec, lang);
  if (language !== 'py') {
    try {
      const opened = openJs(name, cwd);
      return { ...head(opened), ...jsItems(opened) };
    } catch (error) {
      if (language === 'js' || !(error instanceof NotFound) || !(error.notInstalled || error.notAName)) throw error;
      const found = python_(name, { op: 'list' }, cwd, python, error);
      return { ...pythonHead(found, name), items: found.items.map(pythonItem), problems: found.problems };
    }
  }
  const found = python_(name, { op: 'list' }, cwd, python);
  return { ...pythonHead(found, name), items: found.items.map(pythonItem), problems: found.problems };
}

const head = ({ language, name, version, source, root, file, entryPoints, warning }) => ({ language, name, version, source, root, file, entryPoints, warning });

function python_(name, request, cwd, python, jsError) {
  let found;
  try { found = askPython({ module: name.replaceAll('/', '.'), ...request }, { cwd, python }); } catch (error) {
    if (jsError) throw jsError;
    throw error;
  }
  if (!found.found) {
    if (found.state) throw Object.assign(new NotFound(found.state === 'missing' ? `There is no module "${name}": ${found.reason}.` : `It is not certain that "${name}" is a module: ${found.reason}.`), { missingEntry: found.state === 'missing' });
    if (found.hint) throw new NotFound(found.hint);
    const where = found.env ? `the virtual environment ${found.env}` : 'the site-packages of the Python on PATH';
    throw Object.assign(new NotFound(jsError ? `"${name}" is not installed: neither in node_modules (from ${cwd} upwards) nor in ${where}.` : `"${name}" is not installed in ${where}.`), { notInstalled: true });
  }
  return found;
}

const pythonHead = (found, name) => ({
  language: 'py', name: found.module, version: found.distribution?.version ?? (/site-packages|dist-packages/.test(found.file ?? '') ? 'unknown version' : 'standard library'),
  source: found.file?.endsWith('.pyi') ? 'type stubs (.pyi)' : 'Python source', root: found.file ? (/__init__\.pyi?$/.test(found.file) ? dirname(found.file) : dirname(found.file)) : '', file: found.file ?? '',
  entryPoints: found.submodules.map((s) => `${found.module}.${s}`), warning: found.module === name ? null : `Imported as "${found.module}".`,
});

const pythonItem = (d) => ({ ...toItem({ ...d, decls: d.decls.map((x) => ({ ...x, kind: d.kind })) }), members: d.members });

// ------------------------------------------------------------------ show

/** Everything about one symbol, `Class.member` or `namespace.name`. Result: { ...head, state: 'found'|'missing'|'unknown', detail } */
export function show(spec, symbolName, { cwd = process.cwd(), lang, python } = {}) {
  const { language, name } = target(spec, lang);
  if (language !== 'py') {
    try { return showJs(openJs(name, cwd), symbolName); } catch (error) {
      if (error.builtin) return showRuntime(error.builtin, symbolName);
      if (language === 'js' || !(error instanceof NotFound) || !(error.notInstalled || error.notAName)) throw error;
      return showPython(python_(name, { op: 'show', symbol: symbolName }, cwd, python, error), name, symbolName);
    }
  }
  return showPython(python_(name, { op: 'show', symbol: symbolName }, cwd, python), name, symbolName);
}

function showPython(found, name, symbolName) {
  const base = { ...pythonHead(found, name), asked: symbolName };
  if (found.item) {
    // With state `unknown` the signature is known, but not whether the name exists on this system.
    const { item } = found;
    return { ...base, state: found.state, at: found.at, reason: found.reason, detail: { ...item, decls: item.decls, members: item.members?.map((m) => ({ ...m, fullDoc: m.doc, doc: summary(m.doc) })), problems: item.problems ?? [] } };
  }
  const last = found.at.split('.').at(-1);
  const names = found.members ?? [...found.items.map((i) => i.name), ...found.submodules, ...found.hidden];
  return { ...base, state: found.state, at: found.at, scope: found.scope, reason: found.reason, suggestions: nearest(last, names) };
}

function showJs(opened, symbolName) {
  const { graph, container } = opened;
  const base = { ...head(opened), asked: symbolName };
  const parts = symbolName.split('.');
  const verdict = lookupPath(opened, parts);
  if (verdict.state !== 'found') {
    return {
      ...base, state: verdict.state, at: verdict.path, scope: verdict.scope || opened.name, reason: verdict.reason, suggestions: nearest(verdict.path.split('.').at(-1), verdict.names),
      hint: verdict.scope ? null : insideDefault(opened, parts[0]),
    };
  }
  const { symbol, from } = verdict;
  if (!symbol) return { ...base, state: 'found', detail: { name: symbolName, kind: 'property', decls: [], doc: '', note: 'Every JavaScript object or function has it.', members: [], problems: [] } };
  const detail = { ...describe(symbolName, symbol), from, members: [], problems: [] };
  if (symbol.ns === container) detail.note = 'The package has no default export of its own; for CommonJS the default import is the whole module.';
  const space = graph.namespaceOf(symbol);
  if (space) {
    const inner = graph.exports(space);
    detail.exports = [...inner.names].map(([n, r]) => toItem(describe(n, r())));
    detail.problems.push(...inner.problems);
  }
  if (!symbol.ns) {
    const { members, problems: found } = graph.members(symbol);
    detail.members = members.filter(({ member }) => !member.hidden).map(memberItem);
    // A constant whose type cannot be expanded is still shown with its type; no need to warn about that.
    if (detail.members.length || symbol.decls.some(({ decl }) => decl.heritage?.length)) detail.problems.push(...found);
  }
  return { ...base, state: 'found', detail };
}

// A Node module without @types/node: whether the name exists is known, its signature is not.
function showRuntime(spec, symbolName) {
  const verdict = lookupRuntime(spec, symbolName.split('.'));
  const base = { language: 'js', name: spec, version: process.versions.node, source: 'the running Node, names only', root: '', asked: symbolName };
  if (verdict.state === 'found') return { ...base, state: 'found', detail: { name: symbolName, kind: 'value', decls: [], doc: '', note: `${symbolName} exists. Its signature needs @types/node, which is not installed here.`, members: [], problems: [] } };
  return { ...base, state: verdict.state, at: verdict.path, scope: verdict.scope || spec, reason: verdict.reason, suggestions: nearest(symbolName.split('.').at(-1), verdict.names) };
}

// `get` is asked for, but it is axios.get: a member of the default export.
function insideDefault(opened, wanted) {
  return lookupPath(opened, ['default', wanted]).symbol ? `It is a member of the default export: default.${wanted}` : null;
}

// ------------------------------------------------------------------ search

/** Exports and class members that match all words. */
export function search(spec, query, { cwd = process.cwd(), lang, python } = {}) {
  const { language, name } = target(spec, lang);
  const viaPython = (error) => {
    const found = python_(name, { op: 'list', deep: true }, cwd, python, error);
    const entries = found.items.flatMap((d) => [pythonItem(d), ...(d.members ?? []).map((m) => ({ ...m, name: `${d.name}.${m.name}`, doc: summary(m.doc), member: true }))]);
    return { ...pythonHead(found, name), query, results: rank(entries, query), total: entries.length, problems: found.problems };
  };
  if (language === 'py') return viaPython();
  let opened;
  try { opened = openJs(name, cwd); } catch (error) {
    if (language === 'js' || !(error instanceof NotFound) || !(error.notInstalled || error.notAName)) throw error;
    return viaPython(error);
  }
  const { graph } = opened;
  const entries = [];
  const visit = (table, prefix, depth) => {
    for (const [exported, resolveName] of table.names) {
      if (exported === 'export=') continue;
      const symbol = resolveName();
      entries.push(toItem(describe(prefix + exported, symbol)));
      const space = depth < 1 && graph.namespaceOf(symbol);
      if (space) visit(graph.exports(space), `${prefix}${exported}.`, depth + 1);
      for (const { mod, decl, scope } of symbol.decls) {
        for (const member of decl.members ?? []) {
          if (member.name && !member.hidden) entries.push({ ...memberItem({ member, mod, scope }), name: `${prefix}${exported}.${member.name}`, member: true });
        }
      }
    }
  };
  const table = graph.exports(opened.container);
  visit(table, '', 0);
  const seen = new Set();
  const unique = entries.filter((e) => { const key = `${e.file}:${e.line}:${e.signature}`; if (seen.has(key)) return false; seen.add(key); return true; });
  return { ...head(opened), query, results: rank(unique, query), total: unique.length, problems: table.problems };
}
