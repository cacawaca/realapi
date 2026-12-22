import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { pkg, project, run } from './helpers.js';

const TYPES = '/** Loads.\n * @deprecated use open */\nexport declare function load(path: string): void;\nexport declare class Client { send(body: string): void }\nexport type T = 1;';

test('list, show and search print what a reader needs', (t) => {
  const cwd = project(t, pkg(TYPES));
  const list = run(['list', 'lib'], cwd);
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /^lib 1\.2\.3 \(npm\), read from its own types\nfolder: node_modules\/lib\n3 exports/);
  assert.match(list.stdout, /\[deprecated\] function load\(path: string\): void {2}index\.d\.ts:3 {2}\/\/ Loads\./);
  const show = run(['show', 'lib', 'Client'], cwd);
  assert.match(show.stdout, /class Client\n {4}index\.d\.ts:4\n\nmembers\n {2}send\(body: string\): void {2}index\.d\.ts:4/);
  assert.match(run(['search', 'lib', 'send'], cwd).stdout, /1 match for "send"/);
  assert.equal(JSON.parse(run(['list', 'lib', '--json'], cwd).stdout).items.length, 3);
});

test('exit codes', (t) => {
  const cwd = project(t, { ...pkg(TYPES), 'good.ts': 'import { load } from "lib";', 'bad.ts': 'import { lode } from "lib";', 'note.txt': '' });
  const cases = [
    [['--version'], 0], [['--help'], 0], [['check', 'good.ts'], 0],
    [['show', 'lib', 'nope'], 1], [['show', 'lib', 'load.nope'], 1], [['search', 'lib', 'zzz'], 1], [['check', '.'], 1], [['list', 'npm:absent'], 1],
    [[], 2], [['list'], 2], [['bogus'], 2], [['list', 'lib', '--bogus'], 2], [['check', 'none.ts'], 2], [['list', 'lib', '--lang', 'go'], 2], [['list', 'lib', '--dir', 'none'], 2],
  ];
  for (const [args, status] of cases) {
    const result = run(args, cwd);
    assert.equal(result.status, status, `${args.join(' ')}: ${result.stderr}`);
    assert.doesNotMatch(result.stderr, /\n\s+at /, 'no stack traces');
  }
  assert.match(run(['check', '.'], cwd).stdout, /bad\.ts:1:10 {2}lib does not export "lode" \(installed: lib 1\.2\.3\)\. Similar: load/);
  assert.match(run(['show', 'lib', 'nope'], cwd).stdout, /NOT FOUND/);
});

test('long lists say what was left out', (t) => {
  const many = Array.from({ length: 300 }, (_, i) => `export declare function f${i}(): void;`).join('\n');
  const cwd = project(t, pkg(many));
  assert.match(run(['list', 'lib'], cwd).stdout, /functions \(300\), names only\n.*f299/);
  const huge = project(t, pkg(Array.from({ length: 2000 }, (_, i) => `export declare function g${i}(): void;`).join('\n')));
  assert.match(run(['list', 'lib'], huge).stdout, /g0, .* and \d+ more \(search/);
  assert.match(run(['list', 'lib', '--all'], cwd).stdout, /function f299\(\): void/);
});

const META = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
function talk(cwd, messages) {
  const input = messages.map((m) => (typeof m === 'string' ? m : JSON.stringify({ jsonrpc: '2.0', ...m }))).join('\n');
  const result = run(['mcp'], cwd, `${input}\n`);
  assert.equal(result.status, 0, result.stderr);
  return new Map(result.stdout.trim().split('\n').map((l) => JSON.parse(l)).map((m) => [m.id, m]));
}

test('MCP: current protocol', (t) => {
  const cwd = project(t, pkg(TYPES));
  const call = (name, args) => ({ method: 'tools/call', params: { name, arguments: args, _meta: META } });
  const answers = talk(cwd, [
    { id: 1, method: 'server/discover', params: { _meta: META } }, { id: 2, method: 'tools/list', params: { _meta: META } },
    { id: 3, ...call('show_api', { package: 'lib', symbol: 'load' }) }, { id: 4, ...call('show_api', { package: 'lib' }) }, { id: 5, ...call('find_api', { package: 'npm:absent' }) },
    { id: 6, ...call('check_imports', { path: 'x.ts', code: 'import { nope } from "lib"' }) }, { id: 7, ...call('unknown', {}) },
    { id: 8, method: 'tools/list', params: { _meta: { ...META, 'io.modelcontextprotocol/protocolVersion': '2099-01-01' } } }, 'not json', { method: 'notifications/cancelled' },
  ]);
  assert.deepEqual(answers.get(1).result.supportedVersions, ['2026-07-28']);
  assert.equal(answers.get(2).result.tools.length, 3);
  assert.equal(answers.get(2).result.resultType, 'complete');
  assert.match(answers.get(3).result.content[0].text, /function load\(path: string\): void/);
  assert.equal(answers.get(4).result.isError, true);
  assert.match(answers.get(5).result.content[0].text, /not installed/);
  assert.match(answers.get(6).result.content[0].text, /does not export "nope"/);
  assert.equal(answers.get(7).error.code, -32602);
  assert.equal(answers.get(8).error.code, -32022);
  assert.equal(answers.get(null).error.code, -32700);
  assert.equal(answers.size, 9);
});

test('MCP: older clients that start with initialize', (t) => {
  const answers = talk(project(t, pkg(TYPES)), [{ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } } }, { method: 'notifications/initialized' }, { id: 2, method: 'tools/list' }]);
  assert.equal(answers.get(1).result.protocolVersion, '2025-06-18');
  assert.equal(answers.get(1).result.serverInfo.version, JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  assert.equal(answers.get(2).result.resultType, undefined);
  assert.equal(answers.get(2).result.tools.length, 3);
});
