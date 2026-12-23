// `check` and `show` must give the same verdict for the same name, and every name looked up must get one.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkSource, list, NotFound, PythonError, show } from '../src/index.js';
import { askPython } from '../src/python.js';
import { project } from './helpers.js';

let noPython = false;
try { list('json', { lang: 'py' }); } catch (error) { if (!(error instanceof PythonError)) throw error; noPython = 'Python 3.9+ is not installed'; }

/** Checks lines that each look up one name; returns the verdict per line and asserts that nothing was dropped. */
function verdicts(result, lines) {
  assert.equal(result.checked, result.found + result.findings.length + result.unknown.length);
  assert.deepEqual([result.notInstalled, result.projectModules ?? []], [[], []], 'nothing was skipped');
  return lines.map((_, i) => (result.findings.some((f) => f.line === i + 1) ? 'missing' : result.unknown.some((u) => u.line === i + 1) ? 'unknown' : 'found'));
}

// ------------------------------------------------------------------ Python

const STDLIB = ['json', 'json.decoder', 'os', 'os.path', 'posixpath', 'collections.abc', 'xml.etree.ElementTree', 'importlib.metadata', 'concurrent.futures', 'email.message',
  'unittest.mock', 'logging.handlers', 'urllib.parse', 'asyncio', 'typing', 're', 'socket', 'sys', 'math', 'json.codecs', 'json.dumps', 'xml.nope', 'os.nope'];
const INVENTED = ['joinpath', 'parse_all', 'Nope', '_nope', 'fetch_async'];
const KNOWN = { 'os.path': ['join', 'exists', 'splitext'], json: ['loads', 'decoder', '__name__', '__file__'], os: ['path', 'getcwd'], 'json.codecs': ['open'], sys: ['argv'], math: ['pi'], 'collections.abc': ['Mapping'] };

const PACKAGES = {
  'lib/__init__.py': 'from . import core\nfrom .core import get as fetch\nfrom .gone import lost\n__all__ = ["fetch"]\n', 'lib/core.py': 'def get(): ...\nfrom . import helpers as tools\n', 'lib/helpers.py': 'x = 1\n',
  'aliased/__init__.py': 'import sys\nfrom . import real as short\nsys.modules["aliased.short"] = short\n', 'aliased/real.py': 'def go(): ...\n',
  'maybe.py': '__all__ = ["promised"]\nif cond():\n    either = 1\n    sometimes = promised = 1\n    __all__ += ["sometimes"]\nelse:\n    either = 2\nif a: third = 1\nelif b: third = 2\nelse: third = 3\nif a:\n    if b: nested = 1\n    else: other = 1\nalways = 1\n',
  'passes.py': 'from maybe import sometimes, always\nif c():\n    from starred_ import *\n', 'starred_.py': 'starred = 1\n',
  // The platform is that of the test; the Python version comes from pyvenv.cfg, not from the Python that runs the reader.
  'here.py': `import sys, os\nif sys.platform == "${process.platform}":\n    mine = 1\n    from only_a import *\nelse:\n    theirs = 1\n    from only_b import *\nif sys.version_info < (3, 7):\n    old = 1\nelif not sys.version_info[:2] == (2, 7):\n    new = 1\n`,
  'only_a.py': 'module_a = 1\n', 'only_b.py': 'module_b = 1\n',
  'lazy.py': 'def __getattr__(n): ...\n', 'stubbed.py': 'a = b = 1\n', 'stubbed.pyi': 'a: int\n', 'binary.pyd': '', 'starry.py': 'from lib.core import *\nfrom binary import *\n', 'space/part/__init__.py': 'x = 1\n',
};
// [module, name, verdict], so that both commands cannot be wrong in the same way.
const EXPECTED = [
  ['lib', 'fetch', 'found'], ['lib', 'core', 'found'], ['lib', 'helpers', 'found'], ['lib', 'fetchh', 'missing'], ['lib', 'lost', 'unknown'], ['lib', '__path__', 'found'], ['lib', '__version__', 'missing'],
  ['lib.core', 'get', 'found'], ['lib.core', 'tools', 'found'], ['lib.core', 'put', 'missing'], ['lib.core', '__path__', 'missing'], ['lib.core.tools', 'x', 'unknown'], ['lib.core.get', 'x', 'missing'], ['lib.nope', 'x', 'missing'], ['lib.nope.deep', 'x', 'missing'],
  ['aliased.short', 'go', 'found'], ['aliased.short', 'gone', 'missing'], ['aliased.other', 'x', 'unknown'],
  ['lazy', 'x', 'unknown'], ['stubbed', 'a', 'found'], ['stubbed', 'b', 'missing'], ['binary', 'x', 'unknown'], ['starry', 'get', 'found'], ['starry', 'x', 'unknown'],
  ['maybe', 'always', 'found'], ['maybe', 'either', 'found'], ['maybe', 'third', 'found'], ['maybe', 'sometimes', 'unknown'], ['maybe', 'promised', 'found'], ['maybe', 'nested', 'unknown'], ['passes', 'sometimes', 'unknown'], ['passes', 'always', 'found'], ['passes', 'starred', 'unknown'],
  ['here', 'mine', 'found'], ['here', 'theirs', 'unknown'], ['here', 'module_a', 'found'], ['here', 'module_b', 'unknown'], ['here', 'old', 'unknown'], ['here', 'new', 'found'], ['here', 'neither', 'missing'],
  ['space', 'part', 'found'], ['space', 'other', 'unknown'], ['space.other', 'x', 'unknown'], ['space.part', 'x', 'found'],
  ['os.path', 'join', 'found'], ['os.path', 'joinpath', 'missing'], ['json', 'parse', 'missing'], ['json', 'loads', 'found'], ['json.dumps', 'x', 'missing'], ['json.codecs', 'open', 'unknown'], ['sys', 'argv', 'unknown'],
];

function comparePython(pairs, cwd) {
  const ask = (request) => askPython(request, { cwd });
  const shown = ask({ op: 'batch', requests: pairs.map(([module, symbol]) => ({ op: 'show', module, symbol })) }).answers.map((a) => a.state);
  const imports = pairs.map(([module, name]) => `from ${module} import ${name}`);
  const uses = pairs.map(([module, name], i) => `import ${module} as m${i}; m${i}.${name}`);
  for (const lines of [imports, uses]) {
    const checked = verdicts(checkSource(lines.join('\n'), join(cwd, 'app.py')), lines);
    assert.deepEqual(pairs.map(([m, n], i) => `${m} ${n}: ${checked[i]}`), pairs.map(([m, n], i) => `${m} ${n}: ${shown[i]}`));
  }
  return shown;
}

test('Python: check and show agree, on names with a known answer', { skip: noPython }, (t) => {
  const cwd = project(t, { '.venv/pyvenv.cfg': 'version = 3.7.9\n', ...Object.fromEntries(Object.entries(PACKAGES).map(([p, c]) => [`.venv/Lib/site-packages/${p}`, c])) });
  const shown = comparePython(EXPECTED, cwd);
  assert.deepEqual(EXPECTED.map(([m, n], i) => [m, n, shown[i]]), EXPECTED);
});

test('Python: check, show and the interpreter agree on the standard library', { skip: noPython }, (t) => {
  const cwd = project(t, {});
  const lists = askPython({ op: 'batch', requests: STDLIB.map((module) => ({ op: 'list', module })) }, { cwd }).answers;
  const pairs = STDLIB.flatMap((module, i) => [...(lists[i].items ?? []).map((x) => x.name), ...(KNOWN[module] ?? []), ...INVENTED].map((name) => [module, name]));
  assert.ok(pairs.length > 600, `${pairs.length} pairs`);
  const shown = comparePython(pairs, cwd);
  const code = `import json, sys, warnings
warnings.simplefilter("ignore")
def works(m, n):
    try: exec("from %s import %s" % (m, n), {}); return True
    except ImportError: return False
print(json.dumps([works(*p) for p in json.load(sys.stdin)]))`;
  const python = ['python3', 'python'].map((exe) => spawnSync(exe, ['-I', '-S', '-c', code], { encoding: 'utf8', input: JSON.stringify(pairs) })).find((r) => r.status === 0);
  const real = JSON.parse(python.stdout);
  assert.deepEqual(pairs.filter((_, i) => shown[i] === (real[i] ? 'missing' : 'found')), []);
});

// ------------------------------------------------------------------ npm

const TYPES = `
  export declare function load(): void; export { lost } from "./gone";
  export declare class Client { static open(): Client; send(): void }
  export namespace z { function string(): void }
  export declare const table: { [key: string]: number }; export declare const plain: { a: 1 };
  interface Api { get(): void } declare const api: Api; export default api;`;
const NPM = {
  'node_modules/lib/package.json': { name: 'lib', version: '1.0.0', exports: { '.': { types: './index.d.ts', default: './index.js' }, './sub': './sub.mjs', './deep/*': './deep/*.js' } },
  'node_modules/lib/index.d.ts': TYPES, 'node_modules/lib/index.js': 'exports.load = 1; exports.untyped = 2;', 'node_modules/lib/sub.mjs': 'export const one = 1;',
  'node_modules/lib/deep/a.d.ts': 'export * from "absent"; export const here: 1;', 'node_modules/lib/deep/a.js': '',
  'node_modules/fn/package.json': { name: 'fn', version: '1.0.0', main: 'i.js' }, 'node_modules/fn/i.js': 'function f() {} f.extra = 1; module.exports = f;',
  'node_modules/eq/package.json': { name: 'eq', version: '1.0.0', types: 'i.d.ts' }, 'node_modules/eq/i.d.ts': 'interface A { get(): void } declare const a: A; export = a;',
  'node_modules/@s/p/package.json': { name: '@s/p', version: '1.0.0', main: 'i.js' }, 'node_modules/@s/p/i.js': 'module.exports = make(); exports.known = 1;',
};
const NPM_EXPECTED = [
  ['lib', 'load', 'found'], ['lib', 'laod', 'missing'], ['lib', 'lost', 'unknown'], ['lib', 'untyped', 'unknown'], ['lib', 'default', 'found'], ['lib', 'Client', 'found'],
  ['lib/sub', 'one', 'found'], ['lib/sub', 'two', 'missing'], ['lib/sub', 'default', 'missing'], ['lib/deep/a', 'here', 'found'], ['lib/deep/a', 'there', 'unknown'], ['lib/nope', 'x', 'missing'],
  ['fn', 'default', 'found'], ['fn', 'extra', 'found'], ['fn', 'other', 'unknown'], ['eq', 'get', 'found'], ['eq', 'post', 'missing'], ['@s/p', 'known', 'found'], ['@s/p', 'x', 'unknown'],
  ['lib', 'Client.open', 'found'], ['lib', 'Client.opened', 'missing'], ['lib', 'z.string', 'found'], ['lib', 'z.sting', 'missing'], ['lib', 'default.get', 'found'], ['lib', 'default.fetch', 'missing'],
  ['lib', 'plain.a', 'found'], ['lib', 'plain.b', 'missing'], ['lib', 'table.any', 'unknown'], ['lib', 'plain.toString', 'found'], ['lib', 'load.call', 'found'], ['lib', 'load.cal', 'missing'],
];
if (process.getBuiltinModule) NPM_EXPECTED.push(['node:fs', 'readFileSync', 'found'], ['fs', 'readFileAsync', 'missing'], ['node:fs/promises', 'readFile', 'found'], ['constants', 'O_X', 'unknown']);

test('npm: check and show agree, on names with a known answer', (t) => {
  const cwd = project(t, NPM);
  const showState = (module, name) => {
    try { return show(module, name, { cwd, lang: 'js' }).state; } catch (error) {
      assert.ok(error instanceof NotFound && error.missingEntry, error.stack);
      return 'missing';
    }
  };
  assert.deepEqual(NPM_EXPECTED.map(([m, n]) => [m, n, showState(m, n)]), NPM_EXPECTED);

  for (const line of [
    ([m, n], i) => (n.includes('.') ? `import { ${n.split('.')[0]} as x${i} } from "${m}"; x${i}.${n.split('.')[1]};` : `import { ${n} as x${i} } from "${m}";`),
    ([m, n], i) => (n.includes('.') ? `import { ${n.split('.')[0]} as x${i} } from "${m}"; x${i}?.${n.split('.')[1]};` : `const { ${n}: x${i} } = require("${m}");`),
  ]) {
    // One file per name: a missing entry point is reported once per file.
    const checked = NPM_EXPECTED.map((pair, i) => verdicts(checkSource(line(pair, i), join(cwd, 'a.js')), [0])[0]);
    assert.deepEqual(NPM_EXPECTED.map(([m, n], i) => [m, n, checked[i]]), NPM_EXPECTED);
  }
});

test('an instance method on the class itself is found by show and reported by check', (t) => {
  const cwd = project(t, NPM);
  assert.equal(show('lib', 'Client.send', { cwd }).state, 'found');
  const { findings } = checkSource('import { Client } from "lib"; Client.send();', join(cwd, 'a.ts'));
  assert.match(findings[0].message, /exists only on instances of "Client"/);
});
