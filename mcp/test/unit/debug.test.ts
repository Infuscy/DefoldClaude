// The debug tool against a fake engine (engine service + log stream) and a fake Lua debugger (DAP over TCP).
// The fake answers like the debugger in Defold 1.14.1 engines, which looks like this on the wire:
//   > initialize {pathFormat: "path", linesStartAt1: true, supportsVariableType: true, supportsVariablePaging: true}
//   > attach {stopOnEntry: false}            < event initialized
//   > setBreakpoints {source: {path: "/main/util.lua"}, breakpoints: [{line: 4}]}
//   < {breakpoints: [{id: 2, verified: false, line: 4, message: "Pending an executable Lua line"}]}
//   > configurationDone                      < response configurationDone, then the attach response
//   < event breakpoint {reason: "changed", breakpoint: {id: 2, verified: true, line: 4}}
//   < event stopped {reason: "breakpoint", threadId: 1, allThreadsStopped: true, hitBreakpointIds: [2]}
//   > stackTrace {threadId: 1}
//   < {stackFrames: [{id: 5, name: "add", line: 4, source: {path: "main/util.lua"}}, {id: 6, name: "Lua", line: 7, …}]}
//   > variables → {name: "self", value: "GOScriptInstance: 00000235C0439C40", type: "userdata", variablesReference: 17,
//                  namedVariables: 3, indexedVariables: 0}
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { locateDefold } from '../../src/env/locate.js';
import { DapClient, DapError } from '../../src/runtime/dap.js';
import { linesWithCode, versionAtLeast } from '../../src/runtime/debugger.js';
import { getSession, sleep } from '../../src/runtime/engine.js';
import { runtimeSummary } from '../../src/runtime/state.js';
import { debugTool } from '../../src/tools/debug.js';
import { inputTool } from '../../src/tools/input.js';
import { inspectTool } from '../../src/tools/inspect.js';
import { logsTool } from '../../src/tools/logs.js';
import { runTool } from '../../src/tools/run.js';
import { debugInput, inputInput, inspectInput, logsInput, runInput } from '../../src/tools/schemas.js';
import { fakeDap, type FakeDap, type FakeStop, type FakeVar } from './fake-dap.js';
import { fakeEngine, type FakeEngine } from './fake-engine.js';

let tmp: string;
const ctx = { signal: new AbortController().signal, progress: async () => {} };
const text = (r: { content: unknown[] }) => (r.content[0] as { text: string }).text;
const run = async (args: object) => text(await runTool.handler(runInput.parse({ project: tmp, backend: 'bob', wait_seconds: 0, ...args }), ctx));
const debug = async (args: object) => {
  const r = await debugTool.handler(debugInput.parse({ project: tmp, ...args }), ctx);
  return { text: text(r), isError: !!r.isError };
};

const MAIN_SCRIPT = [
  'local util = require "main.util"',
  '',
  'function init(self)',
  '\tself.count = 0',
  '\tlocal total = util.add(2, 3)',
  '\tprint("total", total)',
  'end',
  '',
  '-- counts frames',
  'function update(self, dt)',
  '\tself.count = self.count + 1',
  'end',
  '',
].join('\n');
const UTIL = 'local M = {}\n\nfunction M.add(a, b)\n\tlocal sum = a + b\n\treturn sum\nend\n\nreturn M\n';

const num = (name: string, value: string): FakeVar => ({ name, value, type: 'number' });
const self: FakeVar = {
  name: 'self',
  value: 'GOScriptInstance: 00000235C0439C40',
  type: 'userdata',
  children: [
    { name: 'name', value: '"hero"', type: 'string' },
    num('count', '0'),
    {
      name: 'items',
      value: 'table: 00000235C0439F00',
      type: 'table',
      children: [num('[2]', '2'), num('[1]', '1'), { name: 'x', value: 'vmath.vector3(1, 2, 3)', type: 'userdata' }],
    },
  ],
};
const upvalues: FakeVar[] = [{ name: 'util', value: 'table: 00000235C0431000', type: 'table', children: [{ name: 'add', value: 'function: 00000235C0431100', type: 'function' }] }];
const inAdd = (line: number, locals: FakeVar[]) => ({ name: 'add', path: 'main/util.lua', line, locals });
const inInit = (line: number, locals: FakeVar[] = [self]) => ({ name: 'Lua', path: 'main/main.script', line, locals, upvalues });

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'defold debug '));
  fs.writeFileSync(path.join(tmp, 'game.project'), '[project]\ntitle = Debug\n');
  fs.mkdirSync(path.join(tmp, 'main'));
  fs.writeFileSync(path.join(tmp, 'main', 'main.script'), MAIN_SCRIPT);
  fs.writeFileSync(path.join(tmp, 'main', 'util.lua'), UTIL);
  fs.writeFileSync(path.join(tmp, 'main', 'notes.txt'), 'not code\n');
});
afterEach(async () => {
  const s = getSession(tmp);
  await s?.debug?.detach().catch(() => {});
  if (s && !s.exited) s.exited = { code: null, signal: null };
  s?.logSocket?.destroy();
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** A running attached game whose run_script starts the fake debugger (it prints the port like the engine does). */
async function game(dap: FakeDap, scripts: Buffer[] = []): Promise<FakeEngine> {
  const engine = await fakeEngine({
    onPost(url, body, e) {
      if (url !== '/post/@system/run_script') return;
      scripts.push(body);
      e.emit(`INFO:DEBUGGER: Lua DAP debugger listening on 127.0.0.1:${dap.port}`);
      e.emit(`DEBUG:SCRIPT: Lua DAP debugger port: ${dap.port}`);
    },
  });
  expect(await run({ action: 'attach', port: engine.port })).toContain('Attached to the engine');
  return engine;
}

describe('debug tool', () => {
  // First: the later tests leave a stopped game with a closed debugger behind.
  it('explains what is missing', async () => {
    expect(await debug({ action: 'stack' })).toEqual({
      isError: true,
      text: 'No Lua debugger is attached. debug action=start launches the game with breakpoints; debug action=attach adds the debugger to the running game.',
    });
    expect((await debug({ action: 'attach' })).text).toMatch(/^No game is running for this project/);
    expect((await debug({ action: 'detach' })).text).toBe('No Lua debugger is attached; nothing to detach.');
  });

  it('attaches to a running game, stops at a breakpoint, inspects, evaluates, steps, continues and detaches', async () => {
    const resumes: Record<string, FakeStop | undefined> = {};
    let onResume = () => {};
    const dap = await fakeDap({
      onConfigured(d) {
        if (d.connections > 1) return; // a reattach has no breakpoints
        const id = d.breakpoints.get('/main/util.lua')![0]!.id;
        d.event('breakpoint', { reason: 'changed', breakpoint: { id, verified: true, line: 4 } });
        d.stopAt({ reason: 'breakpoint', hitBreakpointIds: [id], frames: [inAdd(4, [num('a', '2'), num('b', '3')]), inInit(5)] });
      },
      onResume: (command) => {
        onResume();
        return resumes[command];
      },
      evaluate(expression) {
        if (expression === 'a * 10') return num('a * 10', '20');
        if (expression === 'a, b, nil') return [num('', '2'), num('', '3'), { name: '', value: 'nil', type: 'nil' }];
        if (expression === 'self') return { ...self, name: 'self' };
        return `(DAP evaluation):1: attempt to index global 'nosuch' (a nil value)`;
      },
    });
    const scripts: Buffer[] = [];
    const engine = await game(dap, scripts);

    const attached = await debug({
      action: 'attach',
      breakpoints: [
        { path: '/main/util.lua', line: 4 },
        { path: path.join(tmp, 'main', 'main.script'), line: 11, condition: 'self.count == 1', hit_count: 2 },
      ],
      wait_seconds: 3,
    });
    expect(attached.isError).toBe(false);
    // The listener was started in the game through run_script, and its port read from the log.
    expect(scripts[0]!.toString('utf8')).toContain('pcall(debugger.start, 0)');
    expect(attached.text).toContain(`Attached the Lua debugger to the running game (127.0.0.1:${dap.port}).`);
    expect(attached.text).toContain('Paused at a breakpoint: /main/util.lua:4 in add.');
    expect(attached.text).toContain('Stack:\n  #0 /main/util.lua:4 in add\n  #1 /main/main.script:5\n');
    expect(attached.text).toContain('Locals of #0:\n  a = 2\n  b = 3');
    expect(attached.text).not.toContain('Upvalues of #0');
    // Breakpoints went in before configurationDone, one setBreakpoints per file, with condition and hit count.
    const commands = dap.requests.map((r) => r.command);
    expect(commands.slice(0, 6)).toEqual(['initialize', 'attach', 'setBreakpoints', 'setBreakpoints', 'setExceptionBreakpoints', 'configurationDone']);
    expect(dap.requests[0]!.arguments).toMatchObject({ pathFormat: 'path', linesStartAt1: true, supportsVariableType: true, supportsVariablePaging: true });
    expect(dap.requests[3]!.arguments).toEqual({ source: { path: '/main/main.script' }, breakpoints: [{ line: 11, condition: 'self.count == 1', hitCondition: '2' }] });
    expect(dap.exceptionFilters).toEqual(['uncaught']);

    // Another frame, with self expanded two levels (array items in index order) and the upvalues.
    const stack = await debug({ action: 'stack', frame: 1, depth: 2 });
    expect(stack.text).toContain(
      'Locals of #1:\n  self = GOScriptInstance: 00000235C0439C40 (3 fields)\n    count = 0\n    items = table: 00000235C0439F00 (2 items, 1 field)\n      [1] = 1\n      [2] = 2\n      x = vmath.vector3(1, 2, 3)\n    name = "hero"\n',
    );
    expect(stack.text).toContain('Upvalues of #1:\n  util = table: 00000235C0431000 (1 field)\n');
    expect((await debug({ action: 'stack', frame: 5 })).text).toBe('There is no frame #5: the stack has 2 frames (#0–#1).');

    expect((await debug({ action: 'evaluate', expression: 'a * 10' })).text).toBe('a * 10 → 20\n(evaluated in frame #0 (/main/util.lua:4 in add); assignments and calls take effect)');
    expect((await debug({ action: 'evaluate', expression: 'a, b, nil' })).text).toContain('a, b, nil → 3 values:\n  [1] = 2\n  [2] = 3\n  [3] = nil');
    expect((await debug({ action: 'evaluate', expression: 'self', frame: 1, depth: 0 })).text).toMatch(/^self → GOScriptInstance: 00000235C0439C40 \(3 fields\)\n\(evaluated in frame #1/);
    const failed = await debug({ action: 'evaluate', expression: 'nosuch.x' });
    expect(failed).toEqual({ isError: true, text: "nosuch.x: (DAP evaluation):1: attempt to index global 'nosuch' (a nil value)" });

    // Engine-service tools refuse while Lua is paused instead of waiting for an engine that answers nothing.
    const inspect = await inspectTool.handler(inspectInput.parse({ project: tmp }), ctx);
    expect(inspect.isError).toBe(true);
    expect(text(inspect)).toContain('The game is paused in the Lua debugger at /main/util.lua:4 (breakpoint)');
    const input = await inputTool.handler(inputInput.parse({ project: tmp, action: 'key', keys: ['KEY_SPACE'] }), ctx);
    expect(text(input)).toContain('paused in the Lua debugger');
    expect(await run({ action: 'command', command: 'toggle_physics_debug' })).toContain('paused in the Lua debugger');
    expect(engine.posts).not.toContain('/post/@system/toggle_physics_debug');
    expect(text(await logsTool.handler(logsInput.parse({ project: tmp }), ctx))).toContain('Game paused in the Lua debugger at /main/util.lua:4 (breakpoint)');
    expect(runtimeSummary()!.text).toContain('Lua debugger attached, paused at /main/util.lua:4 (breakpoint)');

    resumes.next = { reason: 'step', frames: [inAdd(5, [num('a', '2'), num('b', '3'), num('sum', '5')]), inInit(5)] };
    const step = await debug({ action: 'step_over' });
    expect(step.text).toContain('Stepped to /main/util.lua:5 in add.');
    expect(step.text).toContain('  sum = 5');

    resumes.stepOut = { reason: 'step', frames: [inInit(6, [self, num('total', '5')])] };
    const out = await debug({ action: 'step_out' });
    expect(out.text).toContain('Stepped to /main/main.script:6.');
    expect(out.text).toContain('Locals of #0:\n  self = GOScriptInstance: 00000235C0439C40 (3 fields)\n    count = 0\n    items = table: 00000235C0439F00 (2 items, 1 field)\n    name = "hero"\n  total = 5');

    resumes.continue = {
      reason: 'breakpoint',
      hitBreakpointIds: [dap.breakpoints.get('/main/main.script')![0]!.id],
      frames: [inInit(11, [self, num('dt', '0.10000000000000001')])],
    };
    const cont = await debug({ action: 'continue' });
    expect(cont.text).toContain('Paused at a breakpoint: /main/main.script:11 (if self.count == 1 on visit 2).');
    expect(cont.text).toContain('  dt = 0.1');

    // Replacing the list only sends the files that changed, and clears files that have no breakpoints left.
    const before = dap.requests.length;
    const bps = await debug({
      action: 'breakpoints',
      breakpoints: [
        { path: '/main/main.script', line: 11, log: 'count={self.count}' },
        { path: '/main/main.script', line: 4, condition: 'self.count > 1' },
      ],
      break_on_error: false,
    });
    const sent = dap.requests.slice(before);
    expect(sent.map((r) => [r.command, r.arguments])).toEqual([
      ['setBreakpoints', { source: { path: '/main/main.script' }, breakpoints: [{ line: 11, logMessage: 'count={self.count}' }, { line: 4, condition: 'self.count > 1' }] }],
      ['setBreakpoints', { source: { path: '/main/util.lua' }, breakpoints: [] }],
      ['setExceptionBreakpoints', { filters: [] }],
    ]);
    expect(bps.text).toContain('Breakpoints (2; uncaught Lua errors do not pause):\n  /main/main.script:11 log "count={self.count}": pending');
    expect(bps.text).toContain('Lua is paused at /main/main.script:11 (breakpoint).');

    // Logpoint output and failed conditions go to the game log; with both kinds set, the engine's wording tells them apart.
    dap.event('output', { category: 'console', output: 'count=3\n' });
    dap.event('output', { category: 'console', output: 'request timed out\n' });
    dap.event('output', { category: 'console', output: '(DAP evaluation):1: attempt to compare nil with number\n' });
    dap.event('output', { category: 'console', output: 'main/util.lua:4: Debugger evaluation timed out' });
    await sleep(100);
    const logs = text(await logsTool.handler(logsInput.parse({ project: tmp, grep: 'DEBUGGER' }), ctx));
    expect(logs).toContain('INFO:DEBUGGER: count=3\nINFO:DEBUGGER: request timed out\n');
    expect(logs).toContain('WARNING:DEBUGGER: breakpoint condition failed: (DAP evaluation):1: attempt to compare nil with number');
    expect(logs).toContain('WARNING:DEBUGGER: breakpoint condition failed: main/util.lua:4: Debugger evaluation timed out');
    // With conditions only, all output is about them.
    await debug({ action: 'breakpoints', breakpoints: [{ path: '/main/main.script', line: 4, condition: 'helper()' }] });
    dap.event('output', { category: 'console', output: 'main/helper.lua:2: attempt to call a nil value\n' });
    await sleep(100);
    expect(text(await logsTool.handler(logsInput.parse({ project: tmp, grep: 'helper' }), ctx))).toContain(
      'WARNING:DEBUGGER: breakpoint condition failed: main/helper.lua:2: attempt to call a nil value',
    );

    resumes.continue = {
      reason: 'exception',
      text: "main/main.script:15: attempt to index local 't' (a nil value)",
      frames: [inInit(15, [self, { name: 't', value: 'nil', type: 'nil' }])],
    };
    const error = await debug({ action: 'continue' });
    expect(error.text).toContain(
      "Paused on an uncaught Lua error at /main/main.script:15, before it unwinds the stack:\n  main/main.script:15: attempt to index local 't' (a nil value)",
    );

    // The log written while Lua ran comes with the report.
    resumes.continue = undefined;
    onResume = () => engine.emit('DEBUG:SCRIPT: frame 2');
    const running = await debug({ action: 'continue', wait_seconds: 0.3 });
    expect(running.text).toContain('Lua is running: nothing paused within 0.3 s.');
    expect(running.text).toContain('Log since continuing (1 line):\nDEBUG:SCRIPT: frame 2');
    expect(running.text).toContain('Next: make the game run that code');
    expect((await debug({ action: 'evaluate', expression: 'a' })).isError).toBe(true);
    expect((await debug({ action: 'continue' })).text).toMatch(/^Lua is running, not paused/);

    const paused = await debug({ action: 'pause' });
    expect(paused.text).toContain('Paused at /main/main.script:15.');

    const detached = await debug({ action: 'detach' });
    expect(detached.text).toBe('Detached the Lua debugger and resumed the game. The game keeps running (run action=stop stops it); debug action=attach reconnects.');
    expect(dap.requests.at(-1)!.command).toBe('disconnect');
    expect((await debug({ action: 'stack' })).text).toContain('The Lua debugger is not connected (detached). debug action=attach reconnects.');

    // Reattaching reuses the port the game reported instead of starting another listener.
    const again = await debug({ action: 'attach', wait_seconds: 0.2 });
    expect(again.text).toContain(`Attached the Lua debugger to the running game (127.0.0.1:${dap.port}).`);
    expect(again.text).toContain('No breakpoints; uncaught Lua errors also pause.');
    expect(scripts).toHaveLength(1);
    expect(dap.connections).toBe(2);

    await dap.close();
    await engine.close();
  });

  it('detaches before asking a paused game to exit', async () => {
    const dap = await fakeDap({ onConfigured: (d) => d.stopAt({ reason: 'breakpoint', frames: [inInit(11)] }) });
    let disconnectedFirst: boolean | undefined;
    const engine = await fakeEngine({
      onPost(url) {
        if (url === '/post/@system/exit') disconnectedFirst = dap.requests.some((r) => r.command === 'disconnect');
      },
    });
    await run({ action: 'attach', port: engine.port });
    const attached = await debug({ action: 'attach', port: dap.port, breakpoints: [{ path: '/main/main.script', line: 11 }] });
    expect(attached.text).toContain('Paused at a breakpoint: /main/main.script:11.');
    expect(await run({ action: 'stop' })).toBe('Stopped the game (attached).');
    expect(disconnectedFirst).toBe(true);
    await dap.close();
    await engine.close();
  });

  it('checks breakpoint files, lines and conditions', async () => {
    const dap = await fakeDap();
    const engine = await game(dap);
    await expect(debug({ action: 'attach', breakpoints: [{ path: '/main/notes.txt', line: 1 }] })).rejects.toThrow(
      'Breakpoint /main/notes.txt:1: breakpoints go in Lua code (.script, .gui_script, .render_script or .lua files).',
    );
    await expect(debug({ action: 'attach', breakpoints: [{ path: '/main/missing.script', line: 1 }] })).rejects.toThrow('/main/missing.script does not exist');
    await expect(debug({ action: 'attach', breakpoints: [{ path: '/main/main.script', line: 4, condition: 'self.count ==' }] })).rejects.toThrow(
      'Breakpoint /main/main.script:4: condition "self.count ==" is not a Lua expression',
    );
    expect(dap.connections).toBe(0);

    const attached = await debug({ action: 'attach', breakpoints: [{ path: '/main/main.script', line: 9 }, { path: 'main/util.lua', line: 40 }], wait_seconds: 0.2 });
    expect(attached.text).toContain('Warning: /main/main.script:9 holds no code (blank, a comment or past the end), so it can never be hit. Nearest lines with code: 7 and 10.');
    expect(attached.text).toContain('Warning: /main/util.lua:40 holds no code (blank, a comment or past the end), so it can never be hit. Nearest lines with code: 8.');
    expect(attached.text).toContain('Breakpoints (2; uncaught Lua errors also pause):\n  /main/main.script:9: pending');
    // The breakpoints are still set: the warning may be wrong about generated or library code.
    expect([...dap.breakpoints.keys()]).toEqual(['/main/main.script', '/main/util.lua']);

    // Attaching again changes the breakpoints of the connected debugger.
    const again = await debug({ action: 'attach', breakpoints: [] });
    expect(again.text).toContain(`The Lua debugger is already attached (127.0.0.1:${dap.port}).`);
    expect(dap.breakpoints.size).toBe(0);
    await dap.close();
    await engine.close();
  });

  it('refuses to start on a Defold without the debugger', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'defold old '));
    fs.writeFileSync(path.join(home, 'config'), '[build]\nversion = 1.13.2\neditor_sha1 = 0123456789abcdef\n');
    const saved = process.env.DEFOLD_HOME;
    process.env.DEFOLD_HOME = home;
    try {
      expect(locateDefold({ refresh: true }).install?.version).toBe('1.13.2');
      const r = await debug({ action: 'start' });
      expect(r.isError).toBe(true);
      expect(r.text).toBe(
        'Defold 1.13.2 has no Lua debugger: breakpoints need Defold 1.14.1 or later, whose debug and headless engines include one. Update Defold, or trace with print() and the logs tool.',
      );
    } finally {
      if (saved === undefined) delete process.env.DEFOLD_HOME;
      else process.env.DEFOLD_HOME = saved;
      locateDefold({ refresh: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('DAP client', () => {
  /** A raw TCP server whose handler gets each connection. */
  async function server(onConnection: (socket: net.Socket) => void): Promise<{ port: number; close(): Promise<void> }> {
    const sockets = new Set<net.Socket>();
    const s = net.createServer((c) => {
      sockets.add(c);
      c.on('error', () => {});
      onConnection(c);
    });
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    return {
      port: (s.address() as net.AddressInfo).port,
      close: async () => {
        sockets.forEach((c) => c.destroy());
        await new Promise((r) => s.close(r));
      },
    };
  }
  /** Call `handler` with each framed message the client sends. */
  const onMessages = (c: net.Socket, handler: (message: { seq: number; type: string; command?: string; [key: string]: unknown }) => void) => {
    let buffer = Buffer.alloc(0);
    c.on('data', (d: Buffer) => {
      buffer = Buffer.concat([buffer, d]);
      for (;;) {
        const end = buffer.indexOf('\r\n\r\n');
        if (end < 0) return;
        const length = Number(/Content-Length: (\d+)/.exec(buffer.subarray(0, end).toString())![1]);
        if (buffer.length < end + 4 + length) return;
        const message = JSON.parse(buffer.subarray(end + 4, end + 4 + length).toString('utf8'));
        buffer = buffer.subarray(end + 4 + length);
        handler(message);
      }
    });
  };
  const frame = (message: object) => {
    const body = Buffer.from(JSON.stringify(message), 'utf8');
    return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
  };

  it('reads coalesced and fragmented frames, including UTF-8 split between chunks', async () => {
    const s = await server((c) => {
      c.once('data', () => {
        const both = Buffer.concat([
          frame({ seq: 1, type: 'response', request_seq: 1, command: 'threads', success: true, body: { threads: [{ id: 1, name: 'Lua context 1' }] } }),
          frame({ seq: 2, type: 'event', event: 'output', body: { output: 'héllo ✓\n' } }),
        ]);
        // Send byte by byte from the middle of the second message, splitting its multi-byte characters.
        const cut = both.length - 12;
        c.write(both.subarray(0, cut));
        let i = cut;
        const timer = setInterval(() => {
          if (i >= both.length) return clearInterval(timer);
          c.write(both.subarray(i, i + 1));
          i++;
        }, 2);
      });
    });
    const client = await DapClient.connect('127.0.0.1', s.port);
    const output = client.waitForEvent('output', 2000);
    expect(await client.request('threads')).toEqual({ threads: [{ id: 1, name: 'Lua context 1' }] });
    expect((await output).body).toEqual({ output: 'héllo ✓\n' });
    client.close();
    await s.close();
  });

  it('turns failures, silence and disconnects into errors', async () => {
    const received: Array<{ type: string; [key: string]: unknown }> = [];
    const s = await server((c) => {
      onMessages(c, (message) => {
        received.push(message);
        if (message.command === 'evaluate') c.write(frame({ seq: 1, type: 'response', request_seq: message.seq, command: 'evaluate', success: false, message: 'Lua is running' }));
        if (message.command === 'bye') c.destroy();
        // "silent" gets no answer.
      });
      // A reverse request from the adapter is refused.
      c.write(frame({ seq: 9, type: 'request', command: 'runInTerminal', arguments: {} }));
    });
    const client = await DapClient.connect('127.0.0.1', s.port);
    await expect(client.request('evaluate', { expression: 'x' })).rejects.toEqual(new DapError('Lua is running', 'evaluate'));
    await expect(client.request('silent', {}, 200)).rejects.toThrow('the Lua debugger did not answer silent within 200 ms');
    expect(received).toContainEqual(expect.objectContaining({ type: 'response', request_seq: 9, command: 'runInTerminal', success: false, message: 'not supported' }));
    const pending = client.request('pending', {}, 5000);
    const closed = new Promise<string>((r) => client.onClose(r));
    void client.request('bye').catch(() => {});
    await expect(pending).rejects.toThrow('Lua debugger disconnected (the debugger closed the connection)');
    expect(await closed).toBe('the debugger closed the connection');
    await expect(client.request('after')).rejects.toThrow('Lua debugger disconnected');
    await s.close();
  });

  it('drops a connection whose framing is broken', async () => {
    const s = await server((c) => c.write('Content-Length: nope\r\n\r\n{}'));
    const client = await DapClient.connect('127.0.0.1', s.port);
    const reason = client.closedReason ?? (await new Promise<string>((r) => client.onClose(r)));
    expect(reason).toBe('protocol error: invalid Content-Length');
    await s.close();
  });

  it('reports a port where nothing listens', async () => {
    const s = await server(() => {});
    const port = s.port;
    await s.close();
    await expect(DapClient.connect('127.0.0.1', port)).rejects.toThrow(`cannot connect to the Lua debugger at 127.0.0.1:${port}`);
  });
});

describe('debugger helpers', () => {
  it('finds the lines that hold code', () => {
    const source = [
      'local a = 1', // 1
      '', // 2
      '-- comment', // 3
      '--[[ long', // 4
      'comment ]] local b = 2', // 5
      'local s = [==[', // 6
      'text', // 7
      ']==]', // 8
      'local t = "a\\', // 9
      'b" -- trailing', // 10
      '   ', // 11
      '--[=[', // 12
      ']] still comment', // 13
      ']=]', // 14
      "local u = 'x' end", // 15
    ].join('\r\n');
    expect([...linesWithCode(source)]).toEqual([1, 5, 6, 7, 8, 9, 10, 15]);
    expect([...linesWithCode(MAIN_SCRIPT)]).toEqual([1, 3, 4, 5, 6, 7, 10, 11, 12]);
  });

  it('compares Defold versions', () => {
    expect(versionAtLeast('1.14.1', '1.14.1')).toBe(true);
    expect(versionAtLeast('1.14.0', '1.14.1')).toBe(false);
    expect(versionAtLeast('1.13.2', '1.14.1')).toBe(false);
    expect(versionAtLeast('1.15.0', '1.14.1')).toBe(true);
    expect(versionAtLeast('2.0', '1.14.1')).toBe(true);
    expect(versionAtLeast(undefined, '1.14.1')).toBe(true);
  });
});
