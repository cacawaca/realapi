/** Finds names imported from installed packages that the installed version does not export. */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { openJs, NotFound } from './api.js';
import { Graph } from './graph.js';
import { lookupExport, lookupMember, lookupRuntime } from './lookup.js';
import { nearest } from './match.js';
import { parseModule } from './parse.js';
import { askPython, environment } from './python.js';
import { isBuiltin, Resolver, splitSpecifier } from './resolve.js';
import { langOf, tokenize } from './scan.js';

const JS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts']);
const PY = new Set(['.py', '.pyi']);
const PROJECT_ROOT = new Set(['.git', 'pyproject.toml', 'setup.py', 'setup.cfg', 'requirements.txt', 'package.json', '.venv', 'venv']);
const SKIP = new Set(['node_modules', 'dist', 'build', 'coverage', 'vendor', 'venv', '__pycache__', 'site-packages']);

/**
 * Checks files and folders. Returns { files: [{ file, checked, found, findings, unknown, notInstalled, error }] },
 * where checked is always found + findings + unknown.
 */
export function checkFiles(paths, options = {}) {
  const files = [];
  for (const path of paths) {
    if (statSync(path).isDirectory()) walk(path, files);
    else if (JS.has(extname(path)) || PY.has(extname(path))) files.push(path);
    else throw new NotFound(`${path}: not a JavaScript, TypeScript or Python file.`);
  }
  const graphs = {};
  const sources = [...new Set(files)].map((file) => ({ file, text: readFileSync(file, 'utf8').replace(/^\ufeff/, '') }));
  const python = checkPython(sources.filter((s) => PY.has(extname(s.file))), options.python);
  return { files: sources.map(({ file, text }) => ({ file, ...(python.get(file) ?? checkJs(text, file, graphs)) })) };
}

function walk(folder, files) {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || SKIP.has(entry.name)) continue;
    const path = join(folder, entry.name);
    if (entry.isDirectory()) walk(path, files);
    else if (entry.isFile() && (JS.has(extname(path)) || PY.has(extname(path)))) files.push(path);
  }
}

/** Checks source text as if it were stored at `file`. */
export function checkSource(text, file, { graphs = {}, python } = {}) {
  return PY.has(extname(file)) ? checkPython([{ file, text }], python).get(file) : checkJs(text, file, graphs);
}

// Python starts once for all files that share an environment.
function checkPython(sources, python) {
  const results = new Map();
  const groups = new Map();
  for (const source of sources) {
    const env = environment(dirname(resolve(source.file)));
    if (!groups.has(env)) groups.set(env, []);
    groups.get(env).push(source);
  }
  for (const group of groups.values()) {
    const request = { op: 'check', files: group.map(({ file, text }) => ({ text, own: neighbours(file) })) };
    const answer = askPython(request, { cwd: dirname(resolve(group[0].file)), python });
    group.forEach(({ file }, i) => results.set(file, pythonResult(answer.files[i])));
  }
  return results;
}

// Modules next to the file, or in the folders above it up to the project root, belong to the project and may hide installed ones.
function neighbours(file) {
  const own = new Set();
  let dir = dirname(resolve(file));
  for (let i = 0; i < 6; i++) {
    if (/[\\/](?:site|dist)-packages$/.test(dir) || dirname(dir) === dir) break; // the root holds /sys and /lib, not modules
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { break; }
    for (const e of entries) {
      if (e.isDirectory() ? hasPython(join(dir, e.name)) : e.name.endsWith('.py')) own.add(e.name.replace(/\.py$/, ''));
    }
    if (entries.some((e) => PROJECT_ROOT.has(e.name))) break;
    dir = dirname(dir);
  }
  return [...own];
}

// Python files in the folder, or one level down for packages without __init__.py.
function hasPython(folder) {
  try {
    const entries = readdirSync(folder, { withFileTypes: true });
    return entries.some((e) => /\.pyi?$/.test(e.name))
      || entries.some((e) => e.isDirectory() && !SKIP.has(e.name) && !e.name.startsWith('.') && readdirSync(join(folder, e.name)).some((n) => /\.pyi?$/.test(n)));
  } catch { return false; }
}

function pythonResult(answer) {
  if (answer.error) return { findings: [], unknown: [], notInstalled: [], checked: 0, found: 0, error: answer.error };
  return {
    findings: answer.findings.map(({ candidates, distribution, module, ...f }) => ({ ...f, package: module, version: distribution?.version ?? 'standard library', suggestions: nearest(f.name, candidates), message: `${module} has no "${f.name}"` })),
    unknown: answer.unknown, notInstalled: answer.notInstalled, projectModules: answer.projectModules, checked: answer.checked, found: answer.found,
  };
}

// ------------------------------------------------------------------ JavaScript and TypeScript

function checkJs(text, file, graphs) {
  const result = { findings: [], unknown: [], notInstalled: [], checked: 0, found: 0 };
  const cwd = dirname(resolve(file));
  // One graph for all files: a package that several files import is read once.
  graphs.graph ??= new Graph(new Resolver());
  graphs.opened ??= new Map();
  const { graph } = graphs;
  const mod = parseModule(text, file);
  const tokens = tokenize(text, langOf(file), true);
  const ignored = new Set(text.split('\n').flatMap((line, i) => (line.includes('realapi: ignore') ? [i + 1] : [])));
  const absent = new Set();

  const open = (spec) => {
    if (/^[./#]/.test(spec) || !(isBuiltin(spec) || splitSpecifier(spec))) return null;
    const key = `${cwd}\0${spec}`;
    if (!graphs.opened.has(key)) {
      let value;
      try { value = openJs(spec, cwd, graph); } catch (error) {
        if (!(error instanceof NotFound)) throw error;
        value = { failed: error };
      }
      graphs.opened.set(key, value);
    }
    return graphs.opened.get(key);
  };
  // Every name that is looked up ends here, as exactly one of: found, a finding, unknown.
  const decide = (token, pkg, shown, verdict, message, suggest = (n) => n) => {
    const line = mod.lineAt(token.start);
    if (ignored.has(line)) return;
    result.checked++;
    if (verdict.state === 'found') result.found++;
    else if (verdict.state === 'unknown') result.unknown.push({ line, module: pkg.name, name: shown, reason: verdict.reason });
    else result.findings.push({ line, column: token.start - text.lastIndexOf('\n', token.start - 1), package: pkg.name, version: pkg.version, name: shown, message, suggestions: nearest(shown.split('.').at(-1), verdict.names).map(suggest), file: pkg.file });
  };
  // In TypeScript, a name that JavaScript without types does not have may still be a type, unless it is called.
  const mayBeType = (pkg, verdict, name, use) => verdict.state === 'missing' && !pkg.types && langOf(file) !== 'jsx' && !use.runtime && !tokens.some((t, i) => t.v === name && t.t === 'id' && tokens[i + 1]?.v === '(');
  const orType = (verdict, ...rest) => (mayBeType(...rest) ? { state: 'unknown', reason: 'may be a type; the package comes without types' } : verdict);
  const members = (local, token) => (isRebound(tokens, local, token) ? [] : [...memberUses(tokens, local)]);

  // Without @types/node only the names of the running Node are known, and types such as fs.Stats are not among them.
  const runtime = (use) => {
    const node = { name: use.spec, version: `Node ${process.versions.node}` };
    const judge = (token, name, shown) => {
      const verdict = lookupRuntime(use.spec, [name]);
      const mayBeType = verdict.state === 'missing' && langOf(file) !== 'jsx' && !use.runtime;
      decide(token, node, shown, mayBeType ? { state: 'unknown', reason: 'may be a type; @types/node is not installed' } : verdict, `${use.spec} has no "${name}"`);
    };
    if (!['*', '=', 'default'].includes(use.name)) judge(use.token, use.name, use.name);
    else if (use.local) for (const token of members(use.local, use.token)) judge(token, token.v, `${use.local}.${token.v}`);
  };

  const noEntry = new Set();
  const bindings = new Map(); // local name -> { pkg, name, token }
  for (const use of uses(mod, tokens)) {
    const pkg = open(use.spec);
    if (!pkg) continue;
    if (pkg.failed) {
      const { builtin, missingEntry, notInstalled, entryPoints, message } = pkg.failed;
      if (builtin) runtime(use);
      else if (notInstalled) absent.add(splitSpecifier(use.spec)[0]);
      else if (missingEntry) {
        const [name] = splitSpecifier(use.spec);
        if (!noEntry.has(use.spec)) decide(use.token, { name, version: graph.resolver.find(name, cwd).version }, use.spec, { state: 'missing', names: [] }, `there is no entry point "${use.spec}"`);
        if (!noEntry.has(use.spec) && result.findings.at(-1)?.name === use.spec) result.findings.at(-1).suggestions = nearest(use.spec, entryPoints);
        noEntry.add(use.spec);
      } else decide(use.token, { name: use.spec }, use.name, { state: 'unknown', reason: message });
      continue;
    }
    if (use.local) bindings.set(use.local, { pkg, ...use });
    if (use.name === '*' || use.name === '=') continue; // the module itself; its members follow below
    const verdict = lookupExport(pkg, use.name);
    decide(use.token, pkg, use.name, orType(verdict, pkg, verdict, use.local ?? use.name, use), use.name === 'default' ? `${pkg.name} has no default export` : `${pkg.name} does not export "${use.name}"`);
  }

  for (const [local, use] of bindings) {
    const { pkg, name, token: own } = use;
    const whole = name === '*' || name === '=';
    const base = whole ? null : lookupExport(pkg, name);
    if (base && base.state !== 'found') continue; // decided at the import
    for (const token of members(local, own)) {
      let verdict = whole ? lookupExport(pkg, token.v, true) : lookupMember(pkg, base.symbol, token.v, [name]);
      verdict = orType(verdict, pkg, verdict, token.v, use);
      if (verdict.typeOnly) verdict = { state: 'unknown', reason: `${local} is a type` };
      let message = `"${local}" from ${pkg.name} has no "${token.v}"`;
      if (verdict.instance) {
        verdict = { state: 'missing', names: [] };
        message = `"${token.v}" exists only on instances of "${local}" from ${pkg.name}`;
      }
      decide(token, pkg, `${local}.${token.v}`, verdict, message, (n) => `${local}.${n}`);
    }
  }
  result.notInstalled = [...absent];
  result.findings.sort((a, b) => a.line - b.line || a.column - b.column);
  return result;
}

/** Every name taken from a module: { spec, name, local, token }. name '*' = namespace, '=' = require() */
function uses(mod, tokens) {
  const found = [];
  for (const [local, target] of mod.scope.imports) if (target.spec) found.push({ spec: target.spec, name: target.name, local, token: target.token ?? tokens[0] });
  for (const target of mod.scope.exports.values()) if (target.spec && target.name !== '*') found.push({ spec: target.spec, name: target.name, local: null, token: target.token });
  // const { a, b: c } = require('x')   const x = await import('x')
  tokens.forEach((t, i) => {
    if (t.t !== 'id' || (t.v !== 'require' && t.v !== 'import') || tokens[i + 1]?.v !== '(' || tokens[i + 2]?.t !== 'str' || tokens[i + 3]?.v !== ')' || tokens[i - 1]?.v === '.') return;
    const spec = tokens[i + 2].v;
    const after = tokens[i + 4]?.v === '.' && tokens[i + 5]?.t === 'id' ? tokens[i + 5] : null;
    if (t.v === 'require' && after) { found.push({ spec, name: after.v, local: null, token: after, runtime: true }); return; }
    let j = i - 1;
    if (t.v === 'import') { if (tokens[j]?.v !== 'await') return; j--; }
    if (tokens[j]?.v !== '=' || (after && t.v === 'import')) return;
    if (tokens[j - 1]?.t === 'id' && ['const', 'let', 'var'].includes(tokens[j - 2]?.v)) { found.push({ spec, name: t.v === 'import' ? '*' : '=', local: tokens[j - 1].v, token: tokens[j - 1] }); return; }
    if (tokens[j - 1]?.v !== '}') return;
    for (let k = j - 2; k >= 0 && tokens[k].v !== '{'; k--) {
      if (tokens[k].v === '}' || tokens[k].v === '...' || tokens[k].v === '=') return; // nested patterns and defaults
    }
    for (let k = j - 2; k >= 0; k--) {
      const token = tokens[k];
      const before = tokens[k - 1]?.v;
      if (token.t === 'id' && (before === '{' || before === ',')) found.push({ spec, name: token.v, local: tokens[k + 1].v === ':' ? tokens[k + 2].v : token.v, token, runtime: true });
      if (before === '{' || token.v === '{') break;
    }
  });
  return found;
}

function* memberUses(tokens, local) {
  for (let i = 0; i < tokens.length; i++) {
    const [before, token, dot, member] = [tokens[i - 1], tokens[i], tokens[i + 1], tokens[i + 2]];
    if (token.t !== 'id' || token.v !== local || before?.v === '.' || before?.v === '?.') continue;
    if ((dot?.v !== '.' && dot?.v !== '?.') || member?.t !== 'id') continue;
    if (tokens[i + 3]?.v === '=' && tokens[i + 4]?.v !== '=') continue; // x.y = ... adds the name
    if (isFeatureTest(tokens, i)) continue;
    yield member;
  }
}

// `fs.exists || path.exists`, `typeof x.y`, `if (x.y)`, `x.y?.()`: the code itself asks whether the name is there. i is at `x`.
function isFeatureTest(tokens, i) {
  const v = (at) => tokens[at]?.v;
  const twice = (at, sign) => v(at) === sign && v(at + 1) === sign;
  if (['|', '&', '?'].some((sign) => twice(i + 3, sign) || twice(i - 2, sign))) return true;
  return v(i - 1) === 'typeof' || v(i - 1) === '!' || v(i + 3) === '?.' || (v(i - 2) === 'if' && v(i + 3) === ')');
}

/** Is the name declared again anywhere in the file? Then a use may mean the other one, and nothing is reported. */
function isRebound(tokens, local, own) {
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.t !== 'id' || token.v !== local || token.start === own.start) continue;
    const [before, next] = [tokens[i - 1]?.v, tokens[i + 1]?.v];
    if (before === '.' || before === '?.') continue;
    if (['const', 'let', 'var', 'function', 'class', 'catch', 'namespace', 'enum'].includes(before) || next === '=>') return true;
    if (next === '=' && tokens[i + 2]?.v !== '=') return true;
    if (inPattern(tokens, i)) return true;
  }
  return false;
}

// Inside `(...) =>`, `f(...) {`, or `const {...} =`; looks outwards through the brackets around position i.
function inPattern(tokens, i) {
  let depth = 0;
  for (let j = i - 1, steps = 0; j >= 0 && steps < 4000; j--, steps++) {
    const { t, v } = tokens[j];
    if (t !== 'p') continue;
    if (v === ')' || v === ']' || v === '}') depth++;
    else if (v === ';' && depth === 0) return false;
    else if (v === '(' || v === '[' || v === '{') {
      if (depth) { depth--; continue; }
      const before = tokens[j - 1]?.v;
      if (v !== '(') { if (['const', 'let', 'var'].includes(before)) return true; continue; }
      if (['if', 'while', 'for', 'switch', 'with'].includes(before)) return false;
      const close = closing(tokens, j);
      const after = tokens[close + 1]?.v;
      return after === '=>' || after === '{' || (after === ':' && !['?', ','].includes(before));
    }
  }
  return false;
}

function closing(tokens, open) {
  let depth = 0;
  for (let i = open; i < tokens.length; i++) {
    if (tokens[i].t !== 'p') continue;
    if ('([{'.includes(tokens[i].v)) depth++;
    else if (')]}'.includes(tokens[i].v) && --depth === 0) return i;
  }
  return tokens.length;
}
