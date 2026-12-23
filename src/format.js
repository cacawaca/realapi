/** Compact text for people and models. Whatever is left out is counted and named. */
import { relative, resolve } from 'node:path';
import { wordsOf } from './match.js';
import { slashes } from './resolve.js';

const LIST_LINES = 120;     // exports with a signature in `list`
const LINE_WIDTH = 170;
const NAMES_CHARS = 5000;   // of one group that is listed by name only
const SHOW_CHARS = 9000;    // signatures of members in `show`
const DOC_LINES = 14;

const cut = (text, width) => (text.length > width ? `${text.slice(0, width - 1).trimEnd()}…` : text);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Relative to the package folder when inside it, else to the current folder, else absolute. */
function locator(root) {
  return (file, line) => {
    if (!file) return '';
    const inside = root ? relative(resolve(root), resolve(file)) : '..';
    const shown = inside.startsWith('..') ? nice(file) : inside;
    return `${slashes(shown)}${line ? `:${line}` : ''}`;
  };
}

function nice(file) {
  const path = relative(process.cwd(), file);
  return path.startsWith('..') || /^[a-z]:/i.test(path) ? file : path || '.';
}

function header(result) {
  const lines = [`${result.name} ${result.version} (${result.language === 'py' ? 'Python' : 'npm'}), read from ${result.source}`, ...(result.root ? [`folder: ${slashes(nice(result.root))}`] : [])];
  if (result.warning) lines.push(`note: ${result.warning}`);
  return lines;
}

// Paths inside messages are shortened the same way as everywhere else.
function problemLines(problems, at, max = 4) {
  if (!problems?.length) return [];
  const short = (p) => cut(p.replace(/((?:[A-Za-z]:)?[\\/][^:\n]+\.[a-z]+)(?=[: ])/g, (file) => at(file)), 260);
  return ['', 'Not certain, some names may be missing here:', ...problems.slice(0, max).map((p) => `  ${short(p)}`), ...(problems.length > max ? [`  and ${problems.length - max} more places`] : [])];
}

const GROUPS = [
  ['functions', ['function', 'method']],
  ['classes', ['class']],
  ['constants', ['const', 'let', 'var', 'value', 'variable', 'property', 'enum member', 'attribute']],
  ['enums', ['enum']],
  ['namespaces and modules', ['namespace', 'module']],
  ['types', ['interface', 'type']],
  ['could not be followed', ['unknown']],
];

function someNames(names) {
  let length = 0;
  const shown = names.filter((n) => (length += n.length + 2) <= NAMES_CHARS);
  return shown.join(', ') + (shown.length < names.length ? ` and ${names.length - shown.length} more (search for a word, or list --all)` : '');
}

function itemLine(item, at) {
  const signature = item.kind === 'unknown' ? `${item.name}: ${item.problem ?? '?'}` : withName(item);
  const more = item.more ? ` (+${plural(item.more, 'overload')})` : '';
  const doc = item.doc ? `  // ${cut(item.doc, 90)}` : '';
  return `  ${item.deprecated ? '[deprecated] ' : ''}${cut(signature, LINE_WIDTH)}${more}${item.condition ? ` [only if ${cut(item.condition, 60)}]` : ''}  ${at(item.file, item.line)}${doc}`;
}

// An export can have another name than its declaration: `export { a as b }`, `export default x`.
function withName({ name, kind, signature }) {
  const last = name.split('.').at(-1);
  if (kind === 'namespace' || kind === 'module') return name;
  if (['call', 'construct', 'index', 'mapped'].includes(kind)) return signature;
  return new RegExp(`(?<![\\w$])${last.replace(/[^\w]/g, '\\$&')}(?![\\w$])`).test(signature) ? signature : `${name} = ${signature}`;
}

export function formatList(result, { all = false } = {}) {
  const at = locator(result.root);
  const items = result.items.filter((i) => i.name !== 'export=' || result.items.length === 1 || !result.items.some((o) => o.name === 'default'));
  const lines = [...header(result), `${plural(items.length, 'export')}`];
  let budget = all ? Infinity : LIST_LINES;
  for (const [title, kinds] of GROUPS) {
    const group = items.filter((i) => kinds.includes(i.kind));
    if (!group.length) continue;
    const namesOnly = !all && (title === 'types' || group.length > budget);
    lines.push('', `${title} (${group.length})${namesOnly ? ', names only' : ''}`);
    if (namesOnly) lines.push(`  ${someNames(group.map((i) => i.name + (i.deprecated ? ' [deprecated]' : '')))}`);
    else { for (const item of group) lines.push(itemLine(item, at)); budget -= group.length; }
  }
  if (result.entryPoints?.length) {
    const max = all ? Infinity : 40;
    lines.push('', result.language === 'py' ? 'submodules' : 'other entry points', `  ${result.entryPoints.slice(0, max).join(', ')}${result.entryPoints.length > max ? ` and ${result.entryPoints.length - max} more` : ''}`);
  }
  lines.push(...problemLines(result.problems, at));
  return lines.join('\n');
}

export function formatShow(result) {
  const at = locator(result.root);
  const lines = header(result);
  if (!result.detail) return [...lines, '', ...notFound(result, at)].join('\n');
  const { detail } = result;
  lines.push('');
  if (result.state !== 'found') lines.push(`UNKNOWN whether it exists here: ${problemLines([result.reason], at)[2].trim()}`);
  if (detail.from) lines.push(`${detail.name}, inherited from ${detail.from}`);
  if (detail.deprecated) lines.push('DEPRECATED');
  if (detail.typeOnly && result.language === 'js') lines.push('Type only: it does not exist when the code runs.');
  const shown = detail.decls.slice(0, 40);
  for (const d of shown) lines.push(`${withName({ name: detail.name, kind: detail.kind, signature: cutSignature(d, at) })}`, `    ${at(d.file, d.line)}`);
  if (detail.decls.length > shown.length) lines.push(`and ${detail.decls.length - shown.length} more declarations`);
  if (detail.note) lines.push(detail.note);
  if (detail.doc) {
    const doc = detail.doc.split('\n');
    lines.push('', ...doc.slice(0, DOC_LINES).map((l) => cut(l, 240)), ...(doc.length > DOC_LINES ? [`(${plural(doc.length - DOC_LINES, 'more line')} of documentation at the source)`] : []));
  }
  let left = SHOW_CHARS;
  const print = (title, items) => {
    if (!items.length) return;
    lines.push('', title);
    const names = [];
    for (const item of items) {
      const line = itemLine(item, at);
      if (left < line.length) { names.push(item.name); continue; }
      left -= line.length;
      lines.push(line);
    }
    if (names.length) lines.push(`  names only (${names.length}): ${[...new Set(names)].join(', ')}`);
  };
  print(`exports of ${detail.name}`, (detail.exports ?? []).filter((e) => e.name !== 'export='));
  const members = detail.members ?? [];
  const label = detail.kind === 'module' ? 'names in this module' : 'members';
  // Python classes come with many __special__ and _private names; those are worth a name, not a line.
  const minor = (m) => result.language === 'py' && /^_/.test(m.name) && !['__init__', '__call__', '__new__'].includes(m.name);
  print(label, members.filter((m) => !m.from && !minor(m)));
  const hidden = [...new Set(members.filter((m) => !m.from && minor(m)).map((m) => m.name))];
  if (hidden.length) lines.push(`  names only (${hidden.length}): ${hidden.join(', ')}`);
  for (const base of new Set(members.filter((m) => m.from).map((m) => m.from))) print(`inherited from ${base}`, members.filter((m) => m.from === base && !minor(m)));
  lines.push(...problemLines(detail.problems, at));
  return lines.join('\n');
}

const cutSignature = (d, at) => (d.signature.length > 3000 ? `${d.signature.slice(0, 3000)}\n[cut: ${d.signature.length - 3000} more characters at ${at(d.file, d.line)}]` : d.signature);

function notFound({ name, version, at: wanted, scope, state, reason, suggestions, hint }, at) {
  const where = scope && scope !== name ? `${scope} in ${name} ${version}` : `${name} ${version}`;
  const lines = [state === 'missing' ? `NOT FOUND: ${where} has no "${wanted.split('.').at(-1)}".` : `UNKNOWN: "${wanted}" was not found in ${where}, but the source could not be read completely.`];
  if (reason) lines.push(`  reason: ${problemLines([reason], at)[2].trim()}`);
  if (hint) lines.push(hint);
  if (suggestions?.length) lines.push(`Similar names that exist: ${suggestions.join(', ')}`);
  return lines;
}

export function formatSearch(result, { limit = 25 } = {}) {
  const at = locator(result.root);
  const lines = [...header(result), `${plural(result.results.length, 'match').replace('matchs', 'matches')} for "${result.query}" among ${result.total} exports and members`, ''];
  for (const item of result.results.slice(0, limit)) lines.push(itemLine({ ...item, signature: item.member ? `${item.name.split('.').slice(0, -1).join('.')} > ${item.signature}` : item.signature }, at));
  if (result.results.length > limit) lines.push(`  and ${result.results.length - limit} more; add a word to narrow it down`);
  if (!result.results.length) lines.push('  Nothing contains all of these words. Try one word, or list the exports.');
  if (!result.results.length && result.entryPoints?.length) lines.push(`  Only ${result.name} itself was searched, not: ${result.entryPoints.slice(0, 30).join(', ')}`);
  const wanted = wordsOf(result.query);
  const entries = (result.entryPoints ?? []).filter((e) => wordsOf(e.slice(result.name.length)).some((w) => wanted.includes(w)));
  if (entries.length) lines.push(`  Look also in: ${entries.join(', ')}`);
  lines.push(...problemLines(result.problems, at));
  return lines.join('\n');
}

export function formatCheck({ files }, { verbose = false } = {}) {
  const lines = [];
  const sum = (key) => files.reduce((n, f) => n + (key === 'checked' ? f.checked : f[key].length), 0);
  for (const f of files) {
    const path = slashes(nice(f.file));
    if (f.error) lines.push(`${path}: ${f.error}`);
    for (const x of f.findings) {
      lines.push(`${path}:${x.line}:${x.column}  ${x.message} (installed: ${x.package} ${x.version})${x.suggestions.length ? `. Similar: ${x.suggestions.join(', ')}` : ''}`);
    }
    if (verbose) for (const u of f.unknown) lines.push(`${path}:${u.line}  not certain: ${u.name} from ${u.module}: ${slashes(u.reason.replace(/\S*[\\/](?:node_modules|site-packages)[\\/]/g, ''))}`);
  }
  const unknown = sum('unknown');
  const absent = [...new Set(files.flatMap((f) => f.notInstalled))];
  lines.push(`${plural(sum('findings'), 'problem')} in ${plural(files.length, 'file')}; ${plural(sum('checked'), 'name')} looked up${unknown ? `, ${unknown} of them could not be decided${verbose ? '' : ' (--verbose lists them)'}` : ''}.`);
  if (absent.length) lines.push(`Not installed, so not checked: ${absent.join(', ')}`);
  const own = [...new Set(files.flatMap((f) => f.projectModules ?? []))];
  if (verbose && own.length) lines.push(`Modules with these names are in the project, so not checked: ${own.join(', ')}`);
  return lines.join('\n');
}
