/**
 * Finds installed packages and the files behind an import, the way Node and TypeScript do. Only reads files, and never
 * follows a path of a package to a file outside that package.
 */
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { basename, dirname, join, resolve, sep } from 'node:path';

const MAX_FILE = 20 * 1024 * 1024;
const FALLBACK_TS = [6, 0, 0]; // used for `types@>=5.0` and typesVersions when the project has no TypeScript
const PACKAGE_NAME = /^(?:@[a-z\d~!*'()-][\w.~!*'()-]*\/)?[a-z\d~!*'()_-][\w.~!*'()-]*$/i;

const isFile = (path) => { try { return statSync(path).isFile(); } catch { return false; } };
export const slashes = (path) => path.replaceAll('\\', '/');

export function isBuiltin(spec) {
  return spec.startsWith('node:') || builtinModules.includes(spec);
}

/** Does the running Node have this property, although its types do not mention it? */
export function builtinHas(spec, ...path) {
  try {
    let value = process.getBuiltinModule?.(spec);
    for (const name of path) { if (value === undefined || value === null || !(name in Object(value))) return false; value = value[name]; }
    return value !== undefined;
  } catch { return false; }
}

/** Names a Node module has in the Node that runs now. This is Node's own code, not a package. Null when it cannot tell. */
export function builtinNames(spec) {
  let found;
  try { found = process.getBuiltinModule?.(spec); } catch { return null; }
  if (!found || /constants$/.test(spec)) return null; // constants depend on the operating system
  const names = new Set(['default']);
  for (let o = found; o; o = Object.getPrototypeOf(o)) for (const name of Object.getOwnPropertyNames(o)) names.add(name);
  return [...names];
}

/** 'a/b' -> ['a', './b'],  '@s/a' -> ['@s/a', '.']; null when it is not a package name */
export function splitSpecifier(spec) {
  const parts = spec.split('/');
  const name = parts.splice(0, spec.startsWith('@') ? 2 : 1).join('/');
  if (!PACKAGE_NAME.test(name) || parts.includes('..') || name === 'node_modules') return null;
  return [name, parts.length ? `./${parts.join('/')}` : '.'];
}

export function readText(file) {
  if (statSync(file).size > MAX_FILE) throw new Error('larger than 20 MB');
  return readFileSync(file, 'utf8').replace(/^\ufeff/, '');
}

export class Resolver {
  constructor() {
    this.packages = new Map();
    this.typescript = new Map();
    this.folders = new Map();
    this.targets = new Map();
  }

  /** The nearest installed package called `name`, seen from the folder `from`. */
  find(name, from) {
    for (let dir = resolve(from); ; dir = dirname(dir)) {
      if (!/[\\/]node_modules$/.test(dir)) {
        const found = this.read(join(dir, 'node_modules', name));
        if (found) return found;
      }
      if (dirname(dir) === dir) return null;
    }
  }

  /** Reads a package folder: { name, version, root, link, json } */
  read(folder) {
    if (this.packages.has(folder)) return this.packages.get(folder);
    let found = null;
    const manifest = join(folder, 'package.json');
    if (isFile(manifest)) {
      try {
        const json = JSON.parse(readText(manifest));
        const root = realpathSync(folder);
        if (json && typeof json === 'object') found = { name: typeof json.name === 'string' ? json.name : '', version: String(json.version ?? '?'), root, link: folder, json };
      } catch { found = null; }
    }
    this.packages.set(folder, found);
    return found;
  }

  /** The path when it is an existing file inside the package, else null. */
  inside(pkg, path) {
    const full = resolve(path);
    if (!full.startsWith(pkg.root + sep)) return null;
    const found = this.look(pkg.root, full);
    return found?.file ? found.path : null;
  }

  isFolder(pkg, path) {
    return path === pkg.root || Boolean(path.startsWith(pkg.root + sep) && this.look(pkg.root, path)?.folder);
  }

  // Folder listings are cached: thousands of single file checks are slow on Windows. Links are followed only inside root.
  look(root, path) {
    if (path === root) return { path, folder: true };
    const parent = this.look(root, dirname(path));
    const entry = parent?.folder ? this.list(parent.path).get(basename(path)) : null;
    if (!entry) return null;
    const real = join(parent.path, entry.name);
    if (!entry.isSymbolicLink()) return { path: real, file: entry.isFile(), folder: entry.isDirectory() };
    try {
      const target = realpathSync(real);
      if (!target.startsWith(root + sep)) return null;
      const stat = statSync(target);
      return { path: target, file: stat.isFile(), folder: stat.isDirectory() };
    } catch { return null; }
  }

  list(folder) {
    if (!this.folders.has(folder)) {
      let entries = [];
      try { entries = readdirSync(folder, { withFileTypes: true }); } catch { /* unreadable: treated as empty */ }
      this.folders.set(folder, new Map(entries.map((e) => [e.name, e])));
    }
    return this.folders.get(folder);
  }

  typescriptVersion(from) {
    if (!this.typescript.has(from)) {
      const version = this.find('typescript', from)?.version;
      this.typescript.set(from, version && /^\d+\.\d+/.test(version) ? toNumbers(version) : FALLBACK_TS);
    }
    return this.typescript.get(from);
  }

  // ------------------------------------------------------------------ files next to each other

  /** The file with types for a path written without knowing its extension, or for a .js path. */
  typesAt(pkg, path, folders = true) {
    const has = (p) => this.inside(pkg, p);
    if (/\.d\.[cm]?ts$/i.test(path)) return has(path);
    const js = /\.([cm]?)jsx?$/i.exec(path);
    if (js) {
      const stem = path.slice(0, js.index);
      const c = js[1];
      const found = has(`${stem}.${c}ts`) ?? (c ? null : has(`${stem}.tsx`)) ?? has(`${stem}.d.${c}ts`);
      if (found) return found;
    }
    if (/\.[cm]?tsx?$/i.test(path)) { const found = has(path); if (found) return found; }
    const extension = /\.([a-z\d]+)$/i.exec(path);
    return has(`${path}.ts`) ?? has(`${path}.tsx`) ?? has(`${path}.d.ts`)
      ?? (extension && !js ? has(`${path.slice(0, extension.index)}.d.${extension[1]}.ts`) : null)
      ?? (folders ? this.typesInFolder(pkg, path) : null);
  }

  typesInFolder(pkg, folder) {
    const inner = folder === pkg.root ? pkg : this.inside(pkg, join(folder, 'package.json')) ? this.read(folder) : null;
    if (inner) {
      const { json } = inner;
      const named = [json.types, json.typings].find((v) => typeof v === 'string');
      for (const target of [named, json.main]) {
        if (typeof target !== 'string') continue;
        const found = this.typesAt(pkg, resolve(folder, this.versioned(inner, target, folder))) ?? this.typesAt(pkg, resolve(folder, target));
        if (found) return found;
      }
      const index = this.versioned(inner, 'index', folder);
      if (index !== 'index') { const found = this.typesAt(pkg, resolve(folder, index), false); if (found) return found; }
    }
    return this.isFolder(pkg, folder) ? this.typesAt(pkg, join(folder, 'index'), false) : null;
  }

  // typesVersions: { ">=4.2": { "*": ["ts4.2/*"] } }
  versioned(pkg, path, from) {
    const versions = pkg.json.typesVersions;
    if (!versions || typeof versions !== 'object') return path;
    const ts = this.typescriptVersion(from);
    const range = Object.keys(versions).find((r) => satisfies(ts, r));
    const paths = range && versions[range];
    if (!paths || typeof paths !== 'object') return path;
    const plain = path.replace(/^\.\//, '');
    const match = matchPattern(Object.keys(paths), plain);
    const target = match && [paths[match.key]].flat()[0];
    return typeof target === 'string' ? target.replaceAll('*', match.star) : path;
  }

  jsAt(pkg, path) {
    const has = (p) => this.inside(pkg, p);
    const direct = has(path);
    if (direct) return /\.(?:json|node|css|wasm)$/i.test(direct) ? null : direct;
    for (const e of ['.js', '.mjs', '.cjs', '.jsx']) { const found = has(path + e); if (found) return found; }
    if (!this.isFolder(pkg, path)) return null;
    const inner = path === pkg.root ? pkg : this.read(path);
    const main = inner?.json.module ?? inner?.json.main;
    if (typeof main === 'string' && resolve(path, main) !== path) { const found = this.jsAt(pkg, resolve(path, main)); if (found) return found; }
    return has(join(path, 'index.js')) ?? has(join(path, 'index.mjs')) ?? has(join(path, 'index.cjs'));
  }

  // ------------------------------------------------------------------ package entry points

  /**
   * The file behind `import 'pkg'` or `import 'pkg/sub'`.
   * @returns {{ file, pkg, types: boolean } | { problem: string }}
   */
  entry(pkg, sub, from) {
    const types = this.typesEntry(pkg, sub, from);
    if (types) return { file: types, pkg, types: true };
    const separate = !pkg.name.startsWith('@types/') && this.find(`@types/${pkg.name.replace(/^@/, '').replace('/', '__')}`, from);
    if (separate) {
      const file = this.typesEntry(separate, sub, from);
      if (file) return { file, pkg: separate, types: true };
    }
    const js = this.jsEntry(pkg, sub, from);
    if (js) return { file: js, pkg, types: false };
    if (hasExports(pkg) && !this.isExported(pkg, sub)) return { problem: `${pkg.name} ${pkg.version} has no entry point "${sub === '.' ? pkg.name : pkg.name + sub.slice(1)}"`, missing: true };
    return { problem: `no type declarations and no readable JavaScript found for "${pkg.name}${sub.slice(1)}"` };
  }

  typesEntry(pkg, sub, from) {
    if (hasExports(pkg)) {
      for (const mode of ['import', 'require']) {
        const found = this.target(pkg, pkg.json.exports, sub, ['types', mode, 'node', 'default'], from, (path) => this.typesAt(pkg, path, false));
        if (found) return found;
      }
      return null;
    }
    if (sub === '.') return this.typesInFolder(pkg, pkg.root);
    return this.typesAt(pkg, resolve(pkg.root, this.versioned(pkg, sub, from))) ?? this.typesAt(pkg, resolve(pkg.root, sub));
  }

  jsEntry(pkg, sub, from) {
    if (!hasExports(pkg)) return this.jsAt(pkg, resolve(pkg.root, sub));
    for (const mode of ['import', 'require']) {
      const found = this.target(pkg, pkg.json.exports, sub, [mode, 'node', 'module', 'default'], from, (path) => (/\.json$/.test(path) ? null : this.inside(pkg, path)));
      if (found) return found;
    }
    return null;
  }

  isExported(pkg, sub) {
    const map = subpaths(pkg.json.exports);
    const match = matchPattern(Object.keys(map), sub);
    return Boolean(match) && map[match.key] !== null;
  }

  /** Entry points besides the main one, as import specifiers; patterns stay patterns. */
  entryPoints(pkg) {
    if (!hasExports(pkg)) return [];
    const map = subpaths(pkg.json.exports);
    return Object.keys(map).filter((k) => k !== '.' && map[k] !== null && !k.endsWith('/') && !/\.(?:json|css|scss|wasm)$/.test(k)).map((k) => pkg.name + k.slice(1));
  }

  target(pkg, exports, sub, conditions, from, accept) {
    const map = sub.startsWith('#') ? exports : subpaths(exports);
    const match = matchPattern(Object.keys(map), sub);
    return match ? this.conditional(pkg, map[match.key], match.star, conditions, from, accept) : null;
  }

  conditional(pkg, value, star, conditions, from, accept) {
    if (typeof value === 'string') return value.startsWith('./') ? accept(resolve(pkg.root, value.endsWith('/') ? value + star : value.replaceAll('*', star))) : null;
    if (Array.isArray(value)) {
      for (const v of value) { const found = this.conditional(pkg, v, star, conditions, from, accept); if (found) return found; }
      return null;
    }
    if (!value || typeof value !== 'object') return null;
    for (const [key, inner] of Object.entries(value)) {
      const versioned = key.startsWith('types@') && conditions.includes('types') && satisfies(this.typescriptVersion(from), key.slice(6));
      if (!versioned && !conditions.includes(key)) continue;
      const found = this.conditional(pkg, inner, star, conditions, from, accept);
      if (found) return found;
    }
    return null;
  }

  // ------------------------------------------------------------------ imports inside a package

  /** Resolves `spec` as written in `file` of `pkg`. */
  from(file, pkg, spec) {
    const key = `${dirname(file)}\0${isTyped(file)}\0${spec}`;
    if (!this.targets.has(key)) this.targets.set(key, this.follow(file, pkg, spec));
    return this.targets.get(key);
  }

  follow(file, pkg, spec) {
    if (/^\.\.?(?:\/|$)/.test(spec)) {
      const path = resolve(dirname(file), spec);
      const found = (isTyped(file) ? this.typesAt(pkg, path) : null) ?? this.jsAt(pkg, path);
      if (found) return { file: found, pkg, types: isTyped(found) };
      const outside = path !== pkg.root && !path.startsWith(pkg.root + sep);
      return { problem: outside ? `"${spec}" points outside the package` : `cannot find "${spec}"` };
    }
    if (spec.startsWith('#')) {
      const map = pkg.json.imports;
      const found = map && typeof map === 'object' && (this.target(pkg, map, spec, ['types', 'import', 'node', 'default'], dirname(file), (p) => this.typesAt(pkg, p, false) ?? this.jsAt(pkg, p)));
      return found ? { file: found, pkg, types: isTyped(found) } : { problem: `cannot resolve "${spec}"` };
    }
    const parts = splitSpecifier(spec);
    if (!parts) return { problem: `cannot resolve "${spec}"` };
    const target = parts[0] === pkg.name ? pkg : this.find(parts[0], dirname(file)) ?? this.find(parts[0], dirname(pkg.link));
    if (!target) {
      const separate = this.find(`@types/${parts[0].replace(/^@/, '').replace('/', '__')}`, dirname(file)) ?? this.find(`@types/${parts[0].replace(/^@/, '').replace('/', '__')}`, dirname(pkg.link));
      const found = separate && this.typesEntry(separate, parts[1], dirname(file));
      return found ? { file: found, pkg: separate, types: true } : { problem: `package "${parts[0]}" is not installed`, notInstalled: true };
    }
    return this.entry(target, parts[1], dirname(file));
  }
}

const isTyped = (file) => /\.[cm]?tsx?$/i.test(file);
const hasExports = (pkg) => pkg.json.exports !== undefined && pkg.json.exports !== null;

function subpaths(exports) {
  if (exports && typeof exports === 'object' && !Array.isArray(exports) && Object.keys(exports).some((k) => k.startsWith('.'))) return exports;
  return { '.': exports };
}

// Exact keys win, then the pattern with the longest part before `*`. A key ending in `/` is the old folder form.
function matchPattern(keys, path) {
  if (keys.includes(path) && !path.includes('*')) return { key: path, star: '' };
  let best = null;
  for (const key of keys) {
    const star = key.endsWith('/') ? key.length : key.indexOf('*');
    if (star < 0) continue;
    const [head, tail] = [key.slice(0, star), key.slice(star + 1)];
    if (path.length < head.length + tail.length || !path.startsWith(head) || !path.endsWith(tail)) continue;
    if (!best || head.length > best.head) best = { key, head: head.length, star: path.slice(head.length, path.length - tail.length) };
  }
  return best;
}

const toNumbers = (version) => { const m = /(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(version); return m ? [1, 2, 3].map((i) => Number(m[i] ?? 0)) : [0, 0, 0]; };
const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/** Enough of semver for typesVersions: comparators, ^, ~, x-ranges, `||`. */
export function satisfies(version, range) {
  return range.split('||').some((part) => {
    const tests = part.trim().replace(/([<>=~^]+)\s+/g, '$1').split(/\s+/).filter(Boolean);
    return tests.every((test) => {
      const [, op, rest] = /^([<>=~^]*)(.*)$/.exec(test);
      if (rest === '*' || rest === 'x') return true;
      const low = toNumbers(rest);
      const parts = rest.split('.').filter((p) => /^\d/.test(p)).length;
      const order = compare(version, low);
      if (op === '>=') return order >= 0;
      if (op === '<') return order < 0;
      const next = parts === 1 || op === '^' ? [low[0] + 1, 0, 0] : parts === 2 || op === '~' ? [low[0], low[1] + 1, 0] : [low[0], low[1], low[2] + 1];
      if (op === '<=') return compare(version, next) < 0;
      if (op === '>') return compare(version, next) >= 0;
      return order >= 0 && compare(version, next) < 0;
    });
  });
}
