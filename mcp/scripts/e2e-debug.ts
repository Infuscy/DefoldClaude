// Breakpoint debugging on a temp copy of a Defold project, through the bundled server: debug action=start with
// breakpoints (one in init through a module, one conditional in update, one on a comment line), stack and locals,
// evaluate, step over/out, continue, a logpoint, a pause on an uncaught Lua error, detach; then debug action=attach on a
// game started with run action=start (the listener is started through run_script) and pause.
// Needs Defold 1.14.1 or later. Usage: npx tsx scripts/e2e-debug.ts "<path to a Defold project>" [--keep]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(here, '../../plugins/defold/dist/server.mjs');
const source = process.argv[2];
if (!source) throw new Error('pass a project path');
const keep = process.argv.includes('--keep');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'defold debug '));
const project = path.join(tmpRoot, 'My Game');
fs.cpSync(source, project, { recursive: true, filter: (p) => !/[\\/](build|\.internal)([\\/]|$)/.test('/' + path.relative(source, p)) });
const main = fs.readFileSync(path.join(project, 'main', 'main.collection'), 'utf8');
if (!main.includes('/main/main.script')) throw new Error('expected the main collection to use /main/main.script');
fs.writeFileSync(path.join(project, 'main', 'util.lua'), 'local M = {}\n\nfunction M.add(a, b)\n\tlocal sum = a + b\n\treturn sum\nend\n\nreturn M\n');
fs.writeFileSync(
  path.join(project, 'main', 'main.script'),
  [
    'local util = require "main.util"', // 1
    '', // 2
    'function init(self)', // 3
    '\tself.count = 0', // 4
    '\tself.name = "hero"', // 5
    '\tself.items = { 10, 20, x = vmath.vector3(1, 2, 3) }', // 6
    '\tlocal total = util.add(2, 3)', // 7
    '\tprint("init total", total)', // 8
    'end', // 9
    '-- a comment', // 10
    'function update(self, dt)', // 11
    '\tself.count = self.count + 1', // 12
    '\tif self.count == 30 then', // 13
    '\t\tlocal t = nil', // 14
    '\t\tprint(t.boom)', // 15
    '\tend', // 16
    'end', // 17
    '',
  ].join('\n'),
);

// This process's environment (its defined values) with the temp copy as the server's project.
const inherited = Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined);
const env = { ...Object.fromEntries(inherited), DEFOLD_PROJECT_DIR: project };
const client = new Client({ name: 'defold-e2e-debug', version: '0.0.1' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [serverPath], env, stderr: 'inherit' }));

const failures: string[] = [];
async function call(name: string, args: Record<string, unknown>, expect?: RegExp, isError = false) {
  const res = await client.callTool({ name, arguments: args });
  const text = (res.content as Array<{ type: string; text?: string }>).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  console.log(`\n===== ${name} ${JSON.stringify(args)}${res.isError ? ' [isError]' : ''}`);
  console.log(text.length > 2500 ? text.slice(0, 2500) + '\n…' : text);
  if (expect && !expect.test(text)) failures.push(`${name} ${JSON.stringify(args)}: expected ${expect}`);
  if (!!res.isError !== isError) failures.push(`${name} ${JSON.stringify(args)}: expected isError=${isError}`);
  return text;
}

try {
  await call(
    'debug',
    {
      action: 'start',
      breakpoints: [
        { path: '/main/util.lua', line: 4 },
        { path: '/main/main.script', line: 12, condition: 'self.count == 2' },
        { path: '/main/main.script', line: 10 },
      ],
      wait_seconds: 15,
    },
    /Started headless with the Lua debugger[\s\S]*Warning: \/main\/main\.script:10 holds no code[\s\S]*Paused at a breakpoint: \/main\/util\.lua:4 in add\.[\s\S]*#1 \/main\/main\.script:7\n[\s\S]*Locals of #0:\n {2}a = 2\n {2}b = 3/,
  );
  await call('debug', { action: 'evaluate', expression: 'a * 10' }, /^a \* 10 → 20\n/);
  await call('debug', { action: 'evaluate', expression: 'a, b' }, /^a, b → 2 values:\n {2}\[1\] = 2\n {2}\[2\] = 3/);
  await call('debug', { action: 'evaluate', expression: 'nosuch.x' }, /attempt to index global 'nosuch'/, true);
  await call('debug', { action: 'step_over' }, /Stepped to \/main\/util\.lua:5 in add\.[\s\S]* {2}sum = 5/);
  await call('debug', { action: 'step_out' }, /Stepped to \/main\/main\.script:8\.[\s\S]* {2}total = 5/);
  await call(
    'debug',
    { action: 'stack', depth: 2 },
    /self = GOScriptInstance: [0-9A-Fa-fx]+ \(3 fields\)\n {4}count = 0\n {4}items = table: [0-9A-Fa-fx]+ \(2 items, 1 field\)\n {6}\[1\] = 10\n {6}\[2\] = 20\n {6}x = vmath\.vector3\(1, 2, 3\)\n {4}name = "hero"/,
  );
  await call('inspect', { max_nodes: 5 }, /The game is paused in the Lua debugger at \/main\/main\.script:8 \(step\)/, true);
  await call('status', {}, /Lua debugger attached, paused at \/main\/main\.script:8 \(step\)/);
  await call('debug', { action: 'continue' }, /Paused at a breakpoint: \/main\/main\.script:12 \(if self\.count == 2\)\.[\s\S]*Log since continuing[\s\S]*init total\t5/);
  await call('debug', { action: 'evaluate', expression: 'self.count' }, /^self\.count → 2\n/);
  // Assignments take effect: the logpoint below then counts on from 26.
  await call('debug', { action: 'evaluate', expression: 'self.count = 25' }, /^self\.count = 25 → nil\n/);
  await call(
    'debug',
    { action: 'breakpoints', breakpoints: [{ path: '/main/main.script', line: 12, log: 'count={self.count}' }] },
    /Breakpoints \(1; uncaught Lua errors also pause\):\n {2}\/main\/main\.script:12 log "count=\{self\.count\}": ready/,
  );
  await call(
    'debug',
    { action: 'continue', wait_seconds: 10 },
    /Paused on an uncaught Lua error at \/main\/main\.script:15, before it unwinds the stack:\n {2}main\/main\.script:15: attempt to index local 't' \(a nil value\)[\s\S]*t = nil[\s\S]*INFO:DEBUGGER: count=29/,
  );
  await call('logs', { grep: 'DEBUGGER: count' }, /INFO:DEBUGGER: count=26\nINFO:DEBUGGER: count=27\nINFO:DEBUGGER: count=28\nINFO:DEBUGGER: count=29/);
  await call('debug', { action: 'breakpoints', break_on_error: false }, /uncaught Lua errors do not pause/);
  await call('debug', { action: 'detach' }, /^Detached the Lua debugger and resumed the game\./);
  await new Promise((r) => setTimeout(r, 1000));
  await call('logs', { level: 'error' }, /main\/main\.script:15: attempt to index local 't'/);
  await call('debug', { action: 'stack' }, /The Lua debugger is not connected \(detached\)/, true);
  await call('run', { action: 'stop' }, /Stopped the game \(bob\)/);

  // A game started without the debugger: attach starts the listener in it.
  await call('run', { action: 'start', backend: 'bob', wait_seconds: 1 }, /Started headless/);
  await call(
    'debug',
    { action: 'attach', breakpoints: [{ path: '/main/main.script', line: 12 }], wait_seconds: 5 },
    /Attached the Lua debugger to the running game \(127\.0\.0\.1:\d+\)\.[\s\S]*Paused at a breakpoint: \/main\/main\.script:12\./,
  );
  await call('debug', { action: 'breakpoints', breakpoints: [] }, /No breakpoints; uncaught Lua errors also pause\.\n\nLua is paused/);
  await call('debug', { action: 'continue', wait_seconds: 1 }, /Lua is running: nothing paused within 1 s\./);
  // The next Lua line can be in any script that runs every frame, the render script included.
  await call('debug', { action: 'pause' }, /Paused at \/[\w/]+\.(script|render_script|gui_script|lua):\d+[ .]/);
  await call('run', { action: 'stop' }, /Stopped the game \(bob\)/);
} finally {
  await client.close();
  if (!keep) fs.rmSync(tmpRoot, { recursive: true, force: true });
}
if (failures.length) {
  console.error(`\nFAILED:\n${failures.map((f) => `- ${f}`).join('\n')}`);
  process.exit(1);
}
console.log('\ndebug e2e passed');
