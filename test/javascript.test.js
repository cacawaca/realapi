import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { list, show } from '../src/index.js';
import { names, project } from './helpers.js';

const js = (index, more = {}) => ({ 'node_modules/lib/package.json': { name: 'lib', version: '1.0.0', main: 'index.js' }, 'node_modules/lib/index.js': index, ...more });

// These files are written here, so running them is safe: Node itself says what they export.
const SAME_AS_NODE = {
  'exports.x': 'exports.a = 1; exports.b = function (x, y) {}; module.exports.c = (z) => z; exports["d-e"] = 2;',
  'chained void 0': 'exports.b = exports.a = void 0; exports.a = 1; const b = 2; exports.b = b;',
  object: 'const a = 1; module.exports = { a, b: 2, c() {}, async d() {}, "e": 5, get f() { return 1; } };',
  defineProperty: 'Object.defineProperty(exports, "__esModule", { value: true }); Object.defineProperty(exports, "x", { enumerable: true, get: function () { return 1; } });',
  esbuild: 'var __export = (t, all) => { for (var n in all) Object.defineProperty(t, n, { get: all[n], enumerable: true }); }; var __toCommonJS = (x) => x; var src = {}; var other = {}; __export(other, { no: () => 1 }); __export(src, { yes: () => 1, too: () => 2 }); module.exports = __toCommonJS(src);',
  'strings and comments': '// exports.no = 1\nconst s = "exports.no = 1"; const r = /exports.no = 1/; const t = `${"exports.no = 1"}`; exports.yes = s;',
};
for (const [name, source] of Object.entries(SAME_AS_NODE)) {
  test(`CommonJS, same names as Node: ${name}`, (t) => {
    const cwd = project(t, js(source));
    const real = Object.keys(createRequire(join(cwd, 'x.js'))('lib'));
    const result = list('lib', { cwd });
    assert.deepEqual(names(result), real.sort());
    assert.deepEqual(result.problems, []);
  });
}

test('follows require() into other files, also for export star helpers', (t) => {
  const cwd = project(t, js('__exportStar(require("./a"), exports); exports.sub = require("./b");', {
    'node_modules/lib/a.js': 'exports.one = 1;',
    'node_modules/lib/b.js': '/** Runs. */\nfunction go(fast, ...rest) {}\ngo.version = 1;\nmodule.exports = go;',
  }));
  const result = list('lib', { cwd });
  assert.deepEqual(names(result), ['one', 'sub']);
  const { detail } = show('lib', 'sub', { cwd });
  assert.equal(detail.decls[0].signature, 'function go(fast, ...rest)');
  assert.equal(detail.doc, 'Runs.');
});

test('computed exports are called uncertain instead of missing', (t) => {
  for (const source of ['module.exports = build();', 'exports.a = 1; for (const k of keys) exports[k] = 1;', 'module.exports = { a: 1, ...rest };', '(function (f) { f(exports); })(function (e) { e.x = 1; });', 'console.log(1)']) {
    const cwd = project(t, js(source));
    assert.equal(show('lib', 'zzz', { cwd }).state, 'unknown', source);
  }
});

test('ES modules without types: parameters, classes and re-exports', (t) => {
  const cwd = project(t, {
    'node_modules/lib/package.json': { name: 'lib', version: '1.0.0', type: 'module', exports: './index.js' },
    'node_modules/lib/index.js': 'export const f = async (a, { b } = {}) => { return `${a}`; }\nexport class K { static s = 1; run(x) { if (x) { return {}; } } }\nexport * from "./more.js"\nexport default function main(a) {}\nconst re = /}/; export { re as pattern }',
    'node_modules/lib/more.js': 'export let n = 1, m = [1, 2]; export function* g() {}',
  });
  const result = list('lib', { cwd });
  assert.deepEqual(names(result), ['K', 'default', 'f', 'g', 'm', 'n', 'pattern']);
  assert.equal(result.source, 'JavaScript source, no types');
  assert.equal(result.items.find((i) => i.name === 'f').signature, 'const f = async (a, { b } = {}) =>');
  assert.equal(show('lib', 'K.run', { cwd }).detail.decls[0].signature, 'run(x)');
});
