import assert from 'node:assert/strict';
import { symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { list, NotFound, search, show } from '../src/index.js';
import { satisfies } from '../src/resolve.js';
import { names, pkg, project } from './helpers.js';

const item = (result, name) => result.items.find((i) => i.name === name);

test('declarations in every form', (t) => {
  const cwd = project(t, pkg(`
    /** Adds. Second sentence. */
    export declare function add(a: number, b: number): number;
    export function add(a: string, b: string): string
    export type Shape =
      | { kind: "circle"; r: number }
      | { kind: "a // b; c"; w: number }
    export interface Box<T = {}> extends Partial<{ a: 1 }> { value: T; }
    export declare const one: 1, two: (x: number) => { y: string };
    export declare enum Color { Red = "red", Blue = 1 << 2 }
    export declare abstract class Base { private secret; protected inner(): void; static make(): Base }
    export namespace ns { const deep: number; }
    declare const hidden: string;
    export { hidden as "odd-name" };
    export default class { run(): void }
  `));
  const result = list('lib', { cwd });
  assert.deepEqual(names(result), ['Base', 'Box', 'Color', 'Shape', 'add', 'default', 'ns', 'odd-name', 'one', 'two']);
  assert.deepEqual(result.problems, []);
  const add = item(result, 'add');
  assert.equal(add.signature, 'function add(a: number, b: number): number');
  assert.equal(add.more, 1);
  assert.equal(add.doc, 'Adds.');
  assert.equal(add.line, 3);
  assert.match(item(result, 'Shape').signature, /"a \/\/ b; c"; w: number }$/);
  assert.equal(item(result, 'two').signature, 'const two: (x: number) => { y: string }');
});

test('without `export {}` every declaration of a .d.ts module is exported, with it only the marked ones', (t) => {
  const open = project(t, pkg('export interface A {}\ndeclare const b: number;\nexport default function c(): void;'));
  assert.deepEqual(names(list('lib', { cwd: open })), ['A', 'b', 'default']);
  const closed = project(t, pkg('export interface A {}\ndeclare const b: number;\nexport {};'));
  assert.deepEqual(names(list('lib', { cwd: closed })), ['A']);
});

test('follows re-exports, renames and other packages, and survives cycles', (t) => {
  const cwd = project(t, {
    ...pkg('export * from "./a.js"; export { x as y, default as z } from "./a"; export * as all from "./a.js"; export * from "other"; import { q } from "other"; export { q as own };'),
    'node_modules/lib/a.d.ts': 'export * from "./index"; export const x: 1; export default x;',
    'node_modules/other/package.json': { name: 'other', version: '2.0.0', exports: { '.': { types: './t.d.mts', default: './t.mjs' } } },
    'node_modules/other/t.d.mts': 'export declare function q(): void; declare const _default: 5; export default _default;',
  });
  const result = list('lib', { cwd });
  assert.deepEqual(names(result), ['all', 'own', 'q', 'x', 'y', 'z']);
  assert.match(item(result, 'own').file, /other.t\.d\.mts$/);
  assert.equal(show('lib', 'all.x', { cwd }).state, 'found');
});

test('a re-export that cannot be followed is reported, not dropped', (t) => {
  const cwd = project(t, pkg('export * from "absent"; export { gone } from "./gone.js"; export const here: 1;'));
  const result = list('lib', { cwd });
  assert.match(result.problems[0], /export \* from "absent": package "absent" is not installed/);
  assert.match(item(result, 'gone').problem, /cannot find ".\/gone.js"/);
  const wanted = show('lib', 'nope', { cwd });
  assert.equal(wanted.state, 'unknown', 'the name may come from the package that is not installed');
});

test('export = with a merged namespace, a class or a typed constant', (t) => {
  const fn = project(t, pkg('declare function f(a: string): f.Result; declare namespace f { interface Result { ok: boolean } const version: string } export = f;'));
  assert.deepEqual(names(list('lib', { cwd: fn })), ['Result', 'export=', 'version']);
  const constant = project(t, pkg('interface Api { get(url: string): void; get(url: URL): void } declare const api: Api; export = api;'));
  const found = show('lib', 'get', { cwd: constant });
  assert.equal(found.detail.decls.length, 2);
});

test('a type and a value of one name on `export =` are both kept', (t) => {
  const cwd = project(t, pkg('interface C { Route: string } declare const R: C; declare namespace R { type Route = 1 } export = R;'));
  const { detail } = show('lib', 'Route', { cwd });
  assert.equal(detail.typeOnly, false);
  assert.equal(detail.decls.length, 2);
});

test('declare module "./file" adds to that file (the way @types/lodash is built)', (t) => {
  const cwd = project(t, {
    ...pkg('/// <reference path="./common/array.d.ts" />\nexport = _;\ndeclare const _: _.Static;\ndeclare namespace _ { interface Static { a(): void } }'),
    'node_modules/lib/common/array.d.ts': 'import _ = require("../index"); declare module "../index" { type Many<T> = T[]; interface Static { chunk<T>(x: Many<T>): T[][] } }',
  });
  assert.equal(show('lib', 'chunk', { cwd }).detail.decls[0].signature, 'chunk<T>(x: Many<T>): T[][]');
});

test('members: inheritance, interfaces next to constants, private and unresolvable parts', (t) => {
  const cwd = project(t, pkg(`
    declare class A<T> { constructor(x: T); base(): T; same(): number; #secret; private hush: string }
    export declare class B extends A<string> { /** New. @deprecated */ own?: string; same(): string; static create(): B; get size(): number }
    export interface Err extends Error { code: string }
    export interface Kind { inst: 1 } export declare const Kind: { make(): Kind };
    export type Both = A<1> & { extra: true };
    export type Odd = Pick<A<1>, 'base'>;
  `));
  const b = show('lib', 'B', { cwd }).detail.members;
  assert.deepEqual(b.map((m) => [m.name, m.from ?? null]), [['own', null], ['same', null], ['create', null], ['size', null], ['constructor', 'A'], ['base', 'A']]);
  assert.equal(show('lib', 'B.base', { cwd }).detail.from, 'A');
  assert.equal(show('lib', 'B.nothing', { cwd }).state, 'missing');
  const error = show('lib', 'Err.stack', { cwd });
  assert.equal(error.state, 'unknown');
  assert.match(error.reason, /also inherits from Error/);
  assert.deepEqual(show('lib', 'Kind', { cwd }).detail.members.map((m) => [m.name, Boolean(m.static)]), [['inst', false], ['make', true]]);
  assert.equal(show('lib', 'Both.extra', { cwd }).state, 'found');
  assert.equal(show('lib', 'Odd.base', { cwd }).state, 'unknown', 'Pick is not evaluated, so nothing is claimed');
});

test('a name that does not exist: similar names, and a pointer to the default export', (t) => {
  const cwd = project(t, pkg('export declare function readConfig(): void; interface Api { fetch(): void } declare const api: Api; export default api;'));
  const wrong = show('lib', 'loadConfig', { cwd });
  assert.equal(wrong.state, 'missing');
  assert.deepEqual(wrong.suggestions, ['readConfig']);
  assert.match(show('lib', 'fetch', { cwd }).hint, /default\.fetch/);
});

test('entry points: conditions, patterns, blocked paths, old layouts', (t) => {
  const cwd = project(t, {
    'node_modules/@s/new/package.json': { name: '@s/new', version: '1.0.0', exports: { '.': { 'types@>=99': './no.d.ts', import: { types: './i.d.mts' }, require: { types: './r.d.cts' } }, './f/*': './dist/*.js', './f/private/*': null } },
    'node_modules/@s/new/i.d.mts': 'export const esm: 1;',
    'node_modules/@s/new/r.d.cts': 'export const cjs: 1;',
    'node_modules/@s/new/dist/a.d.ts': 'export const a: 1;',
    'node_modules/@s/new/dist/private/p.d.ts': 'export const p: 1;',
    'node_modules/old/package.json': { name: 'old', version: '1.0.0', main: './lib/main.js', typesVersions: { '<4': { '*': ['ts3/*'] }, '>=4': { '*': ['ts4/*'] } } },
    'node_modules/old/ts4/sub.d.ts': 'export const four: 1;',
    'node_modules/old/lib/main.d.ts': 'export const main: 1;',
  });
  assert.deepEqual(names(list('@s/new', { cwd })), ['esm']);
  assert.deepEqual(names(list('@s/new/f/a', { cwd })), ['a']);
  assert.throws(() => list('@s/new/f/private/p', { cwd }), /has no entry point "@s\/new\/f\/private\/p"/);
  assert.throws(() => list('@s/new/other', { cwd }), NotFound);
  assert.deepEqual(names(list('old/sub', { cwd })), ['four']);
  assert.deepEqual(names(list('old', { cwd })), ['main']);
});

test('separate @types packages, with a note when the versions differ', (t) => {
  const cwd = project(t, {
    'node_modules/@s/lib/package.json': { name: '@s/lib', version: '5.0.0', main: 'index.js' },
    'node_modules/@s/lib/index.js': 'exports.a = 1; exports.b = 2;',
    'node_modules/@types/s__lib/package.json': { name: '@types/s__lib', version: '4.1.0', types: 'index.d.ts' },
    'node_modules/@types/s__lib/index.d.ts': 'export const a: number;',
  });
  const result = list('@s/lib', { cwd });
  assert.equal(result.version, '5.0.0');
  assert.match(result.warning, /types are for version 4\.1\.0/);
  assert.deepEqual(names(result), ['a']);
});

test('never reads outside the package folder', (t) => {
  const cwd = project(t, {
    'secret.d.ts': 'export const leaked: 1;',
    'node_modules/secret.d.ts': 'export const leaked: 1;',
    ...pkg('export * from "../../secret"; export * from "../secret"; export const ok: 1;'),
    'node_modules/evil/package.json': { name: 'evil', version: '1.0.0', types: '../../secret.d.ts', main: '../../secret' },
    'node_modules/worse/package.json': { name: 'worse', version: '1.0.0', exports: './../../secret.d.ts' },
  });
  const result = list('lib', { cwd });
  assert.deepEqual(names(result), ['ok']);
  assert.match(result.problems[0], /points outside the package/);
  assert.throws(() => list('evil', { cwd }), NotFound);
  assert.throws(() => list('worse', { cwd }), NotFound);
  assert.throws(() => list('../lib', { cwd }), NotFound);
  assert.throws(() => list('lib/../../secret', { cwd }), NotFound);
});

test('a link inside a package that leads out of it is not followed', (t) => {
  const cwd = project(t, { 'outside/x.d.ts': 'export const leaked: 1;', ...pkg('export * from "./link/x";') });
  try { symlinkSync(join(cwd, 'outside'), join(cwd, 'node_modules/lib/link'), 'junction'); } catch { t.skip('cannot create links here'); return; }
  assert.deepEqual(names(list('lib', { cwd })), []);
});

test('a linked package folder (pnpm, workspaces) is read', (t) => {
  const cwd = project(t, { 'packages/w/package.json': { name: 'w', version: '0.0.1', types: 'w.d.ts' }, 'packages/w/w.d.ts': 'export const w: 1;', 'node_modules/x/package.json': { name: 'x' } });
  try { symlinkSync(join(cwd, 'packages/w'), join(cwd, 'node_modules/w'), 'junction'); } catch { t.skip('cannot create links here'); return; }
  assert.deepEqual(names(list('w', { cwd })), ['w']);
});

test('BOM, CRLF, non-ASCII names and broken files', (t) => {
  const cwd = project(t, pkg('\ufeffexport const größe: 1;\r\n/** Имя. */\r\nexport function имя(): void;\r\n'));
  const result = list('lib', { cwd });
  assert.deepEqual(names(result), ['größe', 'имя']);
  assert.equal(item(result, 'имя').line, 3);
  assert.equal(item(result, 'имя').doc, 'Имя.');
  for (const broken of ['export interface A { b: {', 'export type X = <', 'export {', 'import', 'export const a: (', '"', 'declare module "', 'class {}}}}', 'export * from']) {
    writeFileSync(join(cwd, 'node_modules/lib/index.d.ts'), broken);
    assert.doesNotThrow(() => list('lib', { cwd }), broken);
  }
});

test('Node modules through @types/node, with a note about the running version', (t) => {
  const cwd = project(t, {
    'node_modules/@types/node/package.json': { name: '@types/node', version: '1.0.0', types: 'index.d.ts' },
    'node_modules/@types/node/index.d.ts': '/// <reference path="fs.d.ts" />',
    'node_modules/@types/node/fs.d.ts': 'declare module "fs" { export function readFileSync(p: string): string; } declare module "node:fs" { export * from "fs"; } declare module "timers" { global { function setTimeout(ms: number): void; var Buf: { from(): void } } import setTimeout = globalThis.setTimeout; export { setTimeout, Buf }; }',
  });
  const result = list('node:fs', { cwd });
  assert.deepEqual(names(result), ['readFileSync']);
  assert.equal(show('timers', 'setTimeout', { cwd }).detail.decls[0].signature, 'function setTimeout(ms: number): void');
  assert.equal(show('timers', 'Buf.from', { cwd }).state, 'found');
  assert.equal(show('timers', 'default.setTimeout', { cwd }).state, 'found');
  assert.match(result.warning, /types describe Node 1\.0\.0/);
});

test('search ranks names before documentation and needs every word', (t) => {
  const cwd = project(t, pkg(`
    /** Sets the retry delay. */ export function wait(): void;
    export interface Options { retryDelay: number; other: string }
    export function retry(): void;
  `));
  assert.deepEqual(search('lib', 'retry', { cwd }).results.map((r) => r.name), ['retry', 'Options.retryDelay', 'wait']);
  assert.deepEqual(search('lib', 'retry delay', { cwd }).results.map((r) => r.name), ['Options.retryDelay', 'wait']);
  assert.deepEqual(search('lib', 'cache', { cwd }).results, []);
});

test('version ranges of typesVersions', () => {
  for (const [range, yes] of [['*', true], ['>=5.0', true], ['>=5.4 <6', true], ['<5.4', false], ['<=5.4', true], ['^5', true], ['~5.3', false], ['4 || 5', true], ['>5.4', false], ['>= 5.2', true]]) assert.equal(satisfies([5, 4, 2], range), yes, range);
});
