/**
 * MCP server on stdin/stdout. Speaks the current revision (2026-07-28: no handshake, server/discover) and the older ones
 * that begin with `initialize`.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { list, NotFound, search, show } from './api.js';
import { checkFiles, checkSource } from './check.js';
import { formatCheck, formatList, formatSearch, formatShow } from './format.js';
import { PythonError } from './python.js';

const MODERN = '2026-07-28';
const LEGACY = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const VERSION_KEY = 'io.modelcontextprotocol/protocolVersion';
const CAPABILITIES_KEY = 'io.modelcontextprotocol/clientCapabilities';

const text = (description) => ({ type: 'string', description });
const PACKAGE = text('Import name, e.g. "zod", "zod/v4", "node:fs" or "requests". Prefix py: or npm: if both languages have it.');
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const TOOLS = [
  {
    name: 'show_api', title: 'Show a real signature', annotations: READ_ONLY,
    description: 'Exact signature, documentation, deprecation, members and file:line of a symbol in the INSTALLED version of an npm or Python package. Use it before calling a library function you are not sure about. Says NOT FOUND, with similar names, when the symbol does not exist.',
    inputSchema: { type: 'object', properties: { package: PACKAGE, symbol: text('Export, or a path such as "ZodString.min", "default.get", "Session.request".') }, required: ['package', 'symbol'], additionalProperties: false },
    run: ({ package: name, symbol }, options) => formatShow(show(name, symbol, options)),
  },
  {
    name: 'find_api', title: 'Find in an installed package', annotations: READ_ONLY,
    description: 'Search exports and class members of an installed package by words from their name, documentation or signature. Without a query it lists all exports.',
    inputSchema: { type: 'object', properties: { package: PACKAGE, query: text('Optional words, e.g. "retry timeout". All must match.') }, required: ['package'], additionalProperties: false },
    run: ({ package: name, query }, options) => (query?.trim() ? formatSearch(search(name, query, options)) : formatList(list(name, options))),
  },
  {
    name: 'check_imports', title: 'Check imports against installed packages', annotations: READ_ONLY,
    description: 'Finds names in a JS, TS or Python file that the installed packages do not export (invented or renamed APIs). Checks imports and `module.name` uses, not argument types or methods of values.',
    inputSchema: { type: 'object', properties: { path: text('File or folder, relative to the project.'), code: text('Optional: check this text as if it were saved at path.') }, required: ['path'], additionalProperties: false },
    run: ({ path, code }, options) => {
      const file = resolve(options.cwd, path);
      return formatCheck(code === undefined ? checkFiles([file], options) : { files: [{ file, ...checkSource(code, file, options) }] }, { verbose: true });
    },
  },
];

const failure = (code, message, data) => Object.assign(new Error(message), { code, data });

export function createServer(options) {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const serverInfo = { name: 'realapi', version };
  const instructions = 'Reads the API of packages installed in this project. Prefer it over memory for library signatures.';
  const capabilities = { tools: {} };

  function call({ name, arguments: args = {} }) {
    const tool = TOOLS.find((t) => t.name === name);
    if (!tool) throw failure(-32602, `Unknown tool: ${name}`);
    const wrong = problemWith(tool.inputSchema, args);
    if (wrong) return { isError: true, content: [{ type: 'text', text: wrong }] };
    try { return { content: [{ type: 'text', text: tool.run(args, options) }] }; } catch (error) {
      const expected = error instanceof NotFound || error instanceof PythonError || error.code === 'ENOENT';
      return { isError: true, content: [{ type: 'text', text: expected && error.code === 'ENOENT' ? `No such file: ${args.path}` : expected ? error.message : `realapi failed: ${error.message}` }] };
    }
  }

  return function handle({ method, params = {} }) {
    const asked = params?._meta?.[VERSION_KEY];
    const modern = asked !== undefined;
    if (modern && asked !== MODERN && !LEGACY.includes(asked)) throw failure(-32022, 'Unsupported protocol version', { supported: [MODERN], requested: asked });
    if (modern && !params._meta[CAPABILITIES_KEY]) throw failure(-32602, `Missing _meta["${CAPABILITIES_KEY}"]`);
    const cached = modern ? { resultType: 'complete', ttlMs: 3_600_000, cacheScope: 'private' } : {};
    const done = modern ? { resultType: 'complete' } : {};
    switch (method) {
      case 'server/discover': return { ...cached, supportedVersions: [MODERN], capabilities, instructions, _meta: { 'io.modelcontextprotocol/serverInfo': serverInfo } };
      case 'initialize': return { protocolVersion: LEGACY.includes(params.protocolVersion) ? params.protocolVersion : LEGACY[0], capabilities, serverInfo, instructions };
      case 'ping': return done;
      case 'tools/list': return { ...cached, tools: TOOLS.map(({ run, ...tool }) => tool) };
      case 'tools/call': return { ...done, ...call(params) };
      default: throw failure(-32601, `Method not found: ${method}`);
    }
  };
}

function problemWith(schema, args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return 'Arguments must be an object.';
  const missing = schema.required.filter((k) => typeof args[k] !== 'string' || !args[k].trim());
  if (missing.length) return `Missing: ${missing.join(', ')}`;
  const unknown = Object.keys(args).filter((k) => !Object.hasOwn(schema.properties, k));
  if (unknown.length) return `Unknown argument: ${unknown.join(', ')}. Known: ${Object.keys(schema.properties).join(', ')}`;
  const wrong = Object.keys(args).filter((k) => typeof args[k] !== 'string');
  return wrong.length ? `Must be text: ${wrong.join(', ')}` : null;
}

/** Serves until stdin ends. */
export function serve(options, input = process.stdin, output = process.stdout) {
  const handle = createServer(options);
  const send = (message) => output.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const lines = createInterface({ input, crlfDelay: Infinity });
  lines.on('line', (line) => {
    if (!line.trim()) return;
    let message;
    try { message = JSON.parse(line); } catch { send({ id: null, error: { code: -32700, message: 'Parse error' } }); return; }
    if (message === null || typeof message !== 'object' || Array.isArray(message) || typeof message.method !== 'string') {
      if (message?.id !== undefined && message?.result === undefined && message?.error === undefined) send({ id: message.id, error: { code: -32600, message: 'Invalid request' } });
      return;
    }
    if (message.id === undefined) return; // notifications need no answer
    try { send({ id: message.id, result: handle(message) }); } catch (error) {
      send({ id: message.id, error: { code: Number.isInteger(error.code) ? error.code : -32603, message: error.message, ...(error.data && { data: error.data }) } });
    }
  });
  return new Promise((done) => { lines.on('close', done); });
}
