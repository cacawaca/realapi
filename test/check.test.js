import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkSource } from '../src/index.js';
import { pkg, project } from './helpers.js';

const TYPES = `
  export declare function load(): void;
  export declare class Client { static open(): Client; send(): void }
  export interface Options { a: 1 }
  export namespace z { function string(): void; type infer<T> = T }
  interface Api { get(): void } declare const api: Api; export default api;
`;
const check = (t, code, { types = TYPES, more = {}, name = 'a.ts', manifest } = {}) => {
  const cwd = project(t, { ...pkg(types, manifest), ...more });
  return checkSource(code, join(cwd, name));
};
const found = (result) => result.findings.map((f) => f.name);

test('finds invented imports with position, version and similar names', (t) => {
  const { findings } = check(t, 'import { load, laod, type Options } from "lib";\nexport { Klient } from "lib";');
  assert.deepEqual(findings.map((f) => [f.name, f.line, f.version]), [['laod', 1, '1.2.3'], ['Klient', 2, '1.2.3']]);
  assert.equal(findings[0].column, 16);
  assert.deepEqual(findings[0].suggestions, ['load']);
  assert.deepEqual(findings[1].suggestions, ['Client']);
});

test('finds invented members of namespaces, classes and typed constants', (t) => {
  const code = 'import api, { z, Client } from "lib"; import * as lib from "lib"; z.string(); z.strin(); Client.open(); Client.opened(); api.get(); api.fetch(); lib.load(); lib.lode(); `${z.nope()}`;';
  assert.deepEqual(found(check(t, code)), ['z.strin', 'Client.opened', 'api.fetch', 'lib.lode', 'z.nope']);
});

test('in TypeScript, a package without types may lack a type, but not a function that is called', (t) => {
  const more = { 'node_modules/js/package.json': { name: 'js', version: '1.0.0', main: 'i.js' }, 'node_modules/js/i.js': 'exports.go = 1;' };
  const code = 'import js, { Header, make } from "js"; make(); let h: js.Payload; js.stop();';
  assert.deepEqual(found(check(t, code, { more })), ['make', 'js.stop']);
  assert.deepEqual(found(check(t, code, { more, name: 'a.js' })), ['Header', 'make', 'js.Payload', 'js.stop']);
});

test('a union of types is not a feature test', (t) => {
  assert.deepEqual(found(check(t, 'import { z } from "lib"; type A = z.infer<1> | z.gone | z.lost;')), ['z.gone', 'z.lost']);
});

test('require and dynamic import', (t) => {
  const code = 'const { load, nope: x } = require("lib"); const lib = require("lib"); lib.load(); lib.gone(); const { away } = await import("lib"); require("lib").never;';
  assert.deepEqual(found(check(t, code, { name: 'a.js', types: 'export declare function load(): void;' })), ['nope', 'away', 'never', 'lib.gone'].sort((a, b) => code.indexOf(a.split('.').at(-1)) - code.indexOf(b.split('.').at(-1))));
});

test('does not flag what is fine or cannot be known', (t) => {
  const fine = {
    'a parameter with the same name': 'import { z } from "lib"; const f = (z) => z.anything; items.map(({ z }) => z.other);',
    'text in JSX, strings and comments': 'import { z } from "lib"; /* z.foo */ const a = "z.foo"; const b = <p>Don\'t z.foo {z.string()}</p>;',
    'properties of other objects': 'import { z } from "lib"; a.z.foo; ({ z: 1 }).z;',
    'instance methods': 'import { Client } from "lib"; Client.open().whatever();',
    'built-in members': 'import { Client, load } from "lib"; Client.name; load.call(null); load.toString();',
    'packages that are not installed': 'import { a } from "absent"; import b from "./own.js"; import c from "@/alias"; import "lib/style.css";',
    'feature tests': 'import * as lib from "lib"; const f = lib.old || lib.older; if (lib.maybe) {} const g = typeof lib.what; lib.a?.(); const h = lib.b ?? 1;',
    'an ignore comment': 'import { nope } from "lib"; // realapi: ignore',
    'assignments that add a name': 'import { load } from "lib"; load.extra = 1;',
  };
  for (const [name, code] of Object.entries(fine)) assert.deepEqual(found(check(t, code, { name: 'a.tsx' })), [], name);
});

test('stays quiet where the types have gaps, but says so', (t) => {
  const result = check(t, 'import { nope } from "lib";', { types: 'export * from "absent";' });
  assert.deepEqual(result.findings, []);
  assert.match(result.unknown[0].reason, /not installed/);
});

test('a name that only the JavaScript has is not called invented', (t) => {
  const result = check(t, 'import { extra, nope } from "lib";', { manifest: { main: 'index.js' }, more: { 'node_modules/lib/index.js': 'exports.load = 1; exports.extra = 2;' } });
  assert.deepEqual(found(result), ['nope']);
  assert.equal(result.unknown[0].name, 'extra');
});

test('default imports: only an ES module without a default is an error', (t) => {
  const code = 'import lib from "lib";';
  const types = 'export declare const a: 1;';
  assert.deepEqual(found(check(t, code, { types, manifest: { main: 'index.js' }, more: { 'node_modules/lib/index.js': 'exports.a = 1;' } })), []);
  assert.deepEqual(found(check(t, code, { types, manifest: { main: 'index.mjs' }, more: { 'node_modules/lib/index.mjs': 'export const a = 1;' } })), ['default']);
});

test('entry points that the package does not have', (t) => {
  const result = check(t, 'import { a } from "lib/v9";', { manifest: { exports: { '.': './index.js', './v8': './index.js' } } });
  assert.deepEqual(found(result), ['lib/v9']);
  assert.deepEqual(result.findings[0].suggestions, ['lib/v8']);
});

test('Node modules without @types/node use the names of the running Node', (t) => {
  const code = 'const fs = require("node:fs"); fs.readFileSync("x"); fs.readFileAsync("x"); const { join, joinAll } = require("path"); const c = require("constants"); c.O_WHATEVER;';
  const result = check(t, code, { name: 'a.js' });
  if (!process.getBuiltinModule) { assert.deepEqual(found(result), []); return; } // Node before 20.16
  assert.deepEqual(found(result), ['fs.readFileAsync', 'joinAll']);
  assert.deepEqual(found(check(t, 'import { PathLike } from "fs";')), [], 'may be a type');
});
