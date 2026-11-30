// A fake Defold Lua debugger for tests: DAP over TCP with scripted stops, stack, variables and evaluation, answering
// like the debugger in Defold 1.14.1 engines (see the raw exchange in the comment of debug.test.ts), and a record of
// every request it received.
import net from 'node:net';

export interface FakeVar {
  name: string;
  value: string;
  type?: string;
  children?: FakeVar[];
}

export interface FakeFrame {
  name: string;
  /** Engine source path: the chunk name without "@", e.g. "main/main.script". */
  path?: string;
  line: number;
  locals?: FakeVar[];
  upvalues?: FakeVar[];
}

export interface FakeStop {
  reason: string;
  frames: FakeFrame[];
  text?: string;
  hitBreakpointIds?: number[];
}

export interface FakeDapScript {
  /** Called once the client sent configurationDone (e.g. to stop at a breakpoint in init). */
  onConfigured?(dap: FakeDap): void;
  /** The stop after continue/next/stepIn/stepOut; undefined keeps Lua running. */
  onResume?(command: string, dap: FakeDap): FakeStop | undefined;
  /** The stop a pause request leads to (default: a pause in the last frames). */
  onPause?(dap: FakeDap): FakeStop | undefined;
  /** Value of an expression: one variable, several (multiple returns) or an error message. */
  evaluate?(expression: string, frame: FakeFrame | undefined): FakeVar | FakeVar[] | string;
}

export interface FakeRequest {
  command: string;
  /** Request arguments as the client sent them. */
  arguments: Record<string, unknown>;
}

export interface FakeDap {
  port: number;
  requests: FakeRequest[];
  /** Breakpoints per source path as last set, with the ids the fake gave them. */
  breakpoints: Map<string, Array<{ id: number; line: number; condition?: string; hitCondition?: string; logMessage?: string }>>;
  exceptionFilters: string[];
  connections: number;
  readonly paused: boolean;
  /** Report a stop (stopped event) and answer stack/scopes/variables for it. */
  stopAt(stop: FakeStop): void;
  event(event: string, body?: object): void;
  close(): Promise<void>;
}

const LUA_RUNNING = 'Lua is running';

export async function fakeDap(script: FakeDapScript = {}): Promise<FakeDap> {
  let socket: net.Socket | undefined;
  let seq = 1;
  let nextId = 1;
  let attachSeq = 0;
  let stop: FakeStop | undefined;
  let lastFrames: FakeFrame[] = [];
  const frameIds = new Map<number, FakeFrame>();
  const refs = new Map<number, FakeVar[]>();
  const refOf = new Map<FakeVar, number>();

  const send = (message: object) => {
    if (!socket || socket.destroyed) return;
    const body = Buffer.from(JSON.stringify({ seq: seq++, ...message }), 'utf8');
    socket.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]));
  };
  const respond = (request: { seq: number; command: string }, body?: object) =>
    send({ type: 'response', request_seq: request.seq, command: request.command, success: true, ...(body ? { body } : {}) });
  const fail = (request: { seq: number; command: string }, message: string) =>
    send({ type: 'response', request_seq: request.seq, command: request.command, success: false, message });

  const register = (vars: FakeVar[]): number => {
    const id = nextId++;
    refs.set(id, vars);
    for (const v of vars) if (v.children) refOf.set(v, register(v.children));
    return id;
  };
  const variable = (v: FakeVar) => {
    const ref = refOf.get(v) ?? 0;
    const indexed = v.children?.filter((c) => /^\[\d+\]$/.test(c.name)).length ?? 0;
    return {
      name: v.name,
      value: v.value,
      type: v.type ?? 'nil',
      variablesReference: ref,
      ...(ref ? { namedVariables: v.children!.length - indexed, indexedVariables: indexed } : {}),
    };
  };

  const dap: FakeDap = {
    port: 0,
    requests: [],
    breakpoints: new Map(),
    exceptionFilters: [],
    connections: 0,
    get paused() {
      return !!stop;
    },
    stopAt(next: FakeStop) {
      stop = next;
      lastFrames = next.frames;
      frameIds.clear();
      refs.clear();
      refOf.clear();
      for (const f of next.frames) frameIds.set(nextId++, f);
      send({
        type: 'event',
        event: 'stopped',
        body: {
          reason: next.reason,
          threadId: 1,
          allThreadsStopped: true,
          ...(next.hitBreakpointIds ? { hitBreakpointIds: next.hitBreakpointIds } : {}),
          ...(next.text ? { text: next.text } : {}),
        },
      });
    },
    event(event, body) {
      send({ type: 'event', event, ...(body ? { body } : {}) });
    },
    close: async () => {
      socket?.destroy();
      await new Promise((r) => server.close(r));
    },
  };

  const resume = (request: { seq: number; command: string }) => {
    respond(request, request.command === 'continue' ? { allThreadsContinued: true } : undefined);
    stop = undefined;
    dap.event('continued', { threadId: 1, allThreadsContinued: true });
    const next = script.onResume?.(request.command, dap);
    if (next) setTimeout(() => dap.stopAt(next), 20);
  };

  const handle = (request: { seq: number; command: string; arguments?: Record<string, unknown> }) => {
    const args = request.arguments ?? {};
    const num = (key: string) => (typeof args[key] === 'number' ? (args[key] as number) : undefined);
    dap.requests.push({ command: request.command, arguments: args });
    switch (request.command) {
      case 'initialize':
        return respond(request, { supportsConfigurationDoneRequest: true, supportsConditionalBreakpoints: true, supportsLogPoints: true });
      case 'attach':
        attachSeq = request.seq;
        return dap.event('initialized');
      case 'setBreakpoints': {
        const list = (args.breakpoints as Array<{ line: number; condition?: string; hitCondition?: string; logMessage?: string }>).map((b) => ({ id: nextId++, ...b }));
        const path = (args.source as { path: string }).path;
        if (list.length) dap.breakpoints.set(path, list);
        else dap.breakpoints.delete(path);
        return respond(request, { breakpoints: list.map((b) => ({ id: b.id, verified: false, line: b.line, message: 'Pending an executable Lua line' })) });
      }
      case 'setExceptionBreakpoints':
        dap.exceptionFilters = args.filters as string[];
        return respond(request);
      case 'configurationDone':
        respond(request);
        send({ type: 'response', request_seq: attachSeq, command: 'attach', success: true });
        return script.onConfigured?.(dap);
      case 'threads':
        return respond(request, { threads: [{ id: 1, name: 'Lua context 1' }] });
      case 'stackTrace': {
        if (!stop) return fail(request, LUA_RUNNING);
        const frames = [...frameIds].map(([id, f]) => ({
          id,
          name: f.name,
          line: f.line,
          column: 1,
          ...(f.path ? { source: { path: f.path, name: f.path.split('/').pop(), sourceReference: 0 } } : {}),
        }));
        return respond(request, { stackFrames: frames, totalFrames: frames.length });
      }
      case 'scopes': {
        if (!stop) return fail(request, LUA_RUNNING);
        const frame = frameIds.get(num('frameId') ?? -1);
        if (!frame) return fail(request, 'Invalid frameId');
        return respond(request, {
          scopes: [
            { name: 'Locals', variablesReference: register(frame.locals ?? []), expensive: false },
            { name: 'Upvalues', variablesReference: register(frame.upvalues ?? []), expensive: false },
            { name: 'Globals', variablesReference: register([]), expensive: true },
          ],
        });
      }
      case 'variables': {
        if (!stop) return fail(request, LUA_RUNNING);
        const vars = refs.get(num('variablesReference') ?? -1);
        if (!vars) return fail(request, 'Invalid variablesReference');
        const start = num('start') ?? 0;
        const count = num('count');
        const page = count ? vars.slice(start, start + count) : vars.slice(start);
        return respond(request, { variables: page.map(variable) });
      }
      case 'evaluate': {
        if (!stop) return fail(request, LUA_RUNNING);
        const frameId = num('frameId');
        const frame = frameId !== undefined ? frameIds.get(frameId) : undefined;
        if (frameId !== undefined && !frame) return fail(request, 'Invalid frameId');
        const expression = String(args.expression);
        const result = script.evaluate?.(expression, frame) ?? `(DAP evaluation):1: attempt to evaluate ${expression}`;
        if (typeof result === 'string') return fail(request, result);
        if (Array.isArray(result)) {
          const ref = register(result.map((v, i) => ({ ...v, name: `[${i + 1}]` })));
          return respond(request, { result: result.map((v) => v.value).join(', '), type: 'tuple', variablesReference: ref, defoldResultCount: result.length });
        }
        if (result.children) refOf.set(result, register(result.children));
        const { name: _name, value, ...rest } = variable(result);
        return respond(request, { result: value, ...rest });
      }
      case 'continue':
      case 'next':
      case 'stepIn':
      case 'stepOut':
        if (!stop) return fail(request, LUA_RUNNING);
        return resume(request);
      case 'pause': {
        if (stop) return fail(request, 'Already paused');
        respond(request);
        const next = script.onPause?.(dap) ?? { reason: 'pause', frames: lastFrames };
        setTimeout(() => dap.stopAt(next), 20);
        return;
      }
      case 'disconnect':
        respond(request);
        dap.event('terminated');
        stop = undefined;
        socket?.end();
        return;
      default:
        return fail(request, 'Unsupported DAP request');
    }
  };

  const server = net.createServer((client) => {
    socket = client;
    dap.connections++;
    let buffer = Buffer.alloc(0);
    client.on('error', () => {});
    client.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const end = buffer.indexOf('\r\n\r\n');
        if (end < 0) return;
        const length = Number(/Content-Length: (\d+)/.exec(buffer.subarray(0, end).toString())![1]);
        if (buffer.length < end + 4 + length) return;
        const request = JSON.parse(buffer.subarray(end + 4, end + 4 + length).toString('utf8'));
        buffer = buffer.subarray(end + 4 + length);
        handle(request);
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  dap.port = (server.address() as net.AddressInfo).port;
  return dap;
}
