// A Lua debugger session on a running engine, through the DAP server that Defold debug and headless engines have
// from 1.14.1: breakpoints, stops, stack, variables, evaluation, stepping and detaching. While Lua is paused the
// engine runs no frames, so its window, engine service and input all wait until it resumes.
import { DapClient, DapError, type DapBody, type DapEvent } from './dap.js';
import type { EngineDebugger } from './engine.js';
import type { LogBuffer } from './logs.js';

export const DEBUGGER_MIN_VERSION = '1.14.1';

/** True when a Defold version string such as "1.14.1" is at least `min`; unknown versions count as new enough. */
export function versionAtLeast(version: string | undefined, min: string): boolean {
  if (!version) return true;
  const a = version.split(/[.-]/).map((p) => Number.parseInt(p, 10));
  const b = min.split('.').map((p) => Number.parseInt(p, 10));
  for (let i = 0; i < b.length; i++) {
    const x = Number.isFinite(a[i]) ? a[i]! : 0;
    if (x !== b[i]) return x > b[i]!;
  }
  return true;
}

export interface BreakpointSpec {
  /** Resource path, e.g. /main/player.script. */
  path: string;
  line: number;
  condition?: string;
  hitCount?: number;
  /** Logpoint message: logged instead of stopping, {expression} interpolated. */
  log?: string;
}

export interface BreakpointState extends BreakpointSpec {
  id?: number;
  /** The engine has seen this line in a loaded Lua function (it cannot know before that code first runs). */
  verified: boolean;
  /** Why the engine refused it. */
  error?: string;
}

export interface StopInfo {
  /** breakpoint, step, pause, entry or exception. */
  reason: string;
  threadId: number;
  /** The error message for reason=exception. */
  text?: string;
  breakpointIds: number[];
}

export interface StackFrame {
  id: number;
  /** Function name, or what the engine knows about it ("Lua" for a callback the engine called, "main" for a chunk). */
  name: string;
  /** Resource path such as /main/player.script; undefined for native (C) frames. */
  path?: string;
  line: number;
}

export interface Variable {
  name: string;
  value: string;
  type?: string;
  /** >0 when the value has members to list (tables, script instances, evaluation results). */
  ref: number;
  named?: number;
  indexed?: number;
}

export interface Scope {
  name: string;
  ref: number;
  expensive: boolean;
}

export interface Evaluation extends Variable {
  /** Number of values a multi-value expression returned; its members are [1], [2], … */
  resultCount?: number;
}

/** The engine's source paths are chunk names without the leading slash ("main/main.script"). */
export function resourcePathOf(sourcePath: string): string {
  const p = sourcePath.replace(/\\/g, '/');
  return p.startsWith('/') || /^[A-Za-z]:\//.test(p) ? p : '/' + p;
}

const ATTACH_TIMEOUT_MS = 10_000;

/**
 * How the engine words a failed breakpoint condition: an error raised in the evaluated chunk (named "(DAP evaluation)"),
 * the evaluation time limit (with the location it stopped at, or without), or a failure without a message.
 */
const CONDITION_ERROR = /^(?:\(DAP evaluation\):\d+: .*|(?:\S+:\d+: )?Debugger evaluation timed out|Breakpoint condition failed)$/;

export class DebugSession implements EngineDebugger {
  status: 'running' | 'paused' | 'closed' = 'running';
  stop?: StopInfo;
  /** Counts stops; resuming returns it and waitForStop waits for it to grow. */
  stops = 0;
  breakpoints: BreakpointState[] = [];
  breakOnError = true;
  closedReason?: string;
  totalFrames?: number;
  private frames?: StackFrame[];
  /** Last breakpoint list sent per source path, to send only the files that changed. */
  private readonly sent = new Map<string, string>();

  private constructor(
    private readonly client: DapClient,
    readonly host: string,
    readonly port: number,
    private readonly logs: LogBuffer,
  ) {
    client.onEvent((e) => this.onEvent(e));
    client.onClose((reason) => {
      this.status = 'closed';
      this.closedReason ??= reason;
      this.stop = undefined;
      this.frames = undefined;
    });
  }

  /**
   * Connect to the engine's DAP listener, attach and install breakpoints before configurationDone. An engine
   * started with debugger.wait=1 runs no script until then, so breakpoints in init are hit too.
   */
  static async attach(options: {
    host: string;
    port: number;
    logs: LogBuffer;
    breakpoints: BreakpointSpec[];
    breakOnError: boolean;
  }): Promise<DebugSession> {
    const client = await DapClient.connect(options.host, options.port);
    const session = new DebugSession(client, options.host, options.port, options.logs);
    try {
      try {
        await client.request('initialize', {
          clientID: 'defold-mcp',
          clientName: 'Defold plugin for Claude Code',
          adapterID: 'defold',
          pathFormat: 'path',
          linesStartAt1: true,
          columnsStartAt1: true,
          supportsVariableType: true,
          supportsVariablePaging: true,
        }, ATTACH_TIMEOUT_MS);
      } catch (err) {
        if (err instanceof DapError && /did not answer/.test(err.message)) {
          throw new Error(
            `The Lua debugger at ${options.host}:${options.port} accepted the connection but does not answer. It serves one client at a time: ` +
              'another debugger (the Defold editor?) may be attached to this game. Detach it there and try again.',
          );
        }
        throw err;
      }
      const initialized = client.waitForEvent('initialized', ATTACH_TIMEOUT_MS);
      // The engine answers attach only after configurationDone.
      const attached = client.request('attach', { stopOnEntry: false }, ATTACH_TIMEOUT_MS * 3);
      attached.catch(() => {});
      await initialized;
      session.breakOnError = options.breakOnError;
      await session.syncBreakpoints(options.breakpoints);
      await client.request('setExceptionBreakpoints', { filters: options.breakOnError ? ['uncaught'] : [] });
      await client.request('configurationDone', {});
      await attached;
      return session;
    } catch (err) {
      client.close('attach failed');
      throw err;
    }
  }

  get paused(): boolean {
    return this.status === 'paused';
  }

  get closed(): boolean {
    return this.status === 'closed';
  }

  /** Where Lua is paused, e.g. "/main/player.script:12 (breakpoint)"; the reason alone until the stack is known. */
  stopSummary(): string {
    if (!this.stop) return 'nothing';
    const top = this.frames?.[0];
    const where = top ? (top.path ? `${top.path}:${top.line}` : top.name) : '';
    return where ? `${where} (${this.stop.reason})` : `a ${this.stop.reason}`;
  }

  /** Replace all breakpoints. Only the files whose breakpoints changed are sent; [] clears them all. */
  async setBreakpoints(list: BreakpointSpec[]): Promise<void> {
    this.requireOpen();
    await this.syncBreakpoints(list);
  }

  async setBreakOnError(enabled: boolean): Promise<void> {
    this.requireOpen();
    await this.client.request('setExceptionBreakpoints', { filters: enabled ? ['uncaught'] : [] });
    this.breakOnError = enabled;
  }

  private async syncBreakpoints(list: BreakpointSpec[]): Promise<void> {
    const byPath = new Map<string, BreakpointSpec[]>();
    for (const bp of list) byPath.set(bp.path, [...(byPath.get(bp.path) ?? []), bp]);
    const next: BreakpointState[] = [];
    for (const path of new Set([...byPath.keys(), ...this.sent.keys()])) {
      const specs = byPath.get(path) ?? [];
      const key = JSON.stringify(specs);
      if (this.sent.get(path) === key) {
        next.push(...this.breakpoints.filter((b) => b.path === path));
        continue;
      }
      const body = await this.client.request<{ breakpoints?: Array<{ id?: number; verified?: boolean; message?: string }> }>('setBreakpoints', {
        source: { path },
        breakpoints: specs.map((b) => ({
          line: b.line,
          ...(b.condition ? { condition: b.condition } : {}),
          ...(b.hitCount ? { hitCondition: String(b.hitCount) } : {}),
          ...(b.log !== undefined ? { logMessage: b.log } : {}),
        })),
      });
      specs.forEach((spec, i) => {
        const r = body.breakpoints?.[i];
        next.push({ ...spec, id: r?.id, verified: !!r?.verified, error: r && r.id === undefined ? r.message : undefined });
      });
      if (specs.length) this.sent.set(path, key);
      else this.sent.delete(path);
    }
    this.breakpoints = next;
  }

  /** Resume (continue or a step) from the current stop; returns the stop count to pass to waitForStop. */
  async resume(command: 'continue' | 'next' | 'stepIn' | 'stepOut'): Promise<number> {
    const stop = this.requirePaused();
    const before = { status: this.status, stop: this.stop, frames: this.frames, totalFrames: this.totalFrames };
    const stops = this.stops;
    // Mark running first: the stop that follows a step can arrive together with this response.
    this.status = 'running';
    this.stop = undefined;
    this.frames = undefined;
    try {
      await this.client.request(command, { threadId: stop.threadId });
    } catch (err) {
      if (this.stops === stops && this.status === 'running') Object.assign(this, before);
      throw err;
    }
    return stops;
  }

  /** Ask Lua to stop at the next line it runs; returns the stop count to pass to waitForStop. */
  async pause(): Promise<number> {
    this.requireOpen();
    const stops = this.stops;
    if (this.status === 'paused') return stops - 1;
    const threads = await this.client.request<{ threads?: Array<{ id: number }> }>('threads', {});
    const threadId = threads.threads?.[0]?.id;
    if (!threadId) throw new Error('The engine has no Lua thread to pause.');
    await this.client.request('pause', { threadId });
    return stops;
  }

  /**
   * Wait until a stop newer than `after` (from resume/pause, or this.stops to wait for the next one), the session
   * closes, `abort` says so or the time runs out.
   */
  async waitForStop(after: number, timeoutMs: number, abort?: () => boolean): Promise<'stopped' | 'closed' | 'timeout' | 'aborted'> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (this.status === 'paused' && this.stops > after) return 'stopped';
      if (this.status === 'closed') return 'closed';
      if (abort?.()) return 'aborted';
      if (Date.now() >= deadline) return 'timeout';
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  /** The paused thread's stack, innermost frame first (at most 50 frames; totalFrames has the full depth). */
  async stack(): Promise<StackFrame[]> {
    const stop = this.requirePaused();
    if (this.frames) return this.frames;
    const stops = this.stops;
    const body = await this.client.request<{
      stackFrames?: Array<{ id: number; name?: string; line?: number; source?: { path?: string } }>;
      totalFrames?: number;
    }>('stackTrace', { threadId: stop.threadId, startFrame: 0, levels: 50 });
    const frames = (body.stackFrames ?? []).map((f) => ({
      id: f.id,
      name: f.name ?? '?',
      line: f.line ?? 0,
      path: f.source?.path ? resourcePathOf(f.source.path) : undefined,
    }));
    // A resume while the request was out makes these frames stale.
    if (this.stops === stops && this.status === 'paused') {
      this.frames = frames;
      this.totalFrames = body.totalFrames ?? frames.length;
    }
    return frames;
  }

  async scopes(frameId: number): Promise<Scope[]> {
    this.requirePaused();
    const body = await this.client.request<{ scopes?: Array<{ name: string; variablesReference: number; expensive?: boolean }> }>('scopes', { frameId });
    return (body.scopes ?? []).map((s) => ({ name: s.name, ref: s.variablesReference, expensive: !!s.expensive }));
  }

  async variables(ref: number, count?: number): Promise<Variable[]> {
    this.requirePaused();
    const body = await this.client.request<{ variables?: DapBody[] }>('variables', { variablesReference: ref, ...(count ? { start: 0, count } : {}) });
    return (body.variables ?? []).map(toVariable);
  }

  /** Evaluate Lua (an expression or statements) in a frame of the paused thread, or in its globals without one. */
  async evaluate(expression: string, frameId?: number): Promise<Evaluation> {
    this.requirePaused();
    const body = await this.client.request<DapBody>('evaluate', { expression, context: 'repl', ...(frameId !== undefined ? { frameId } : {}) });
    return { ...toVariable({ ...body, name: expression, value: body.result }), resultCount: typeof body.defoldResultCount === 'number' ? body.defoldResultCount : undefined };
  }

  /** Disconnect; the engine resumes Lua and keeps running, and its listener accepts a new client later. */
  async detach(): Promise<void> {
    if (this.status === 'closed') return;
    try {
      await this.client.request('disconnect', { terminateDebuggee: false }, 3000);
    } catch {
      // Closing the connection detaches too.
    }
    this.closedReason = 'detached';
    this.client.close('detached');
  }

  private onEvent(e: DapEvent): void {
    const body = e.body;
    switch (e.event) {
      case 'stopped':
        this.status = 'paused';
        this.stops++;
        this.frames = undefined;
        this.totalFrames = undefined;
        this.stop = {
          reason: String(body.reason ?? 'pause'),
          threadId: Number(body.threadId),
          text: typeof body.text === 'string' ? body.text : undefined,
          breakpointIds: Array.isArray(body.hitBreakpointIds) ? body.hitBreakpointIds.map(Number) : [],
        };
        // Fetch the location now, so tools that cannot run while paused can say where.
        void this.stack().catch(() => {});
        break;
      case 'continued':
        this.status = 'running';
        this.stop = undefined;
        this.frames = undefined;
        break;
      case 'breakpoint': {
        const changed = body.breakpoint as { id?: number; verified?: boolean } | undefined;
        const bp = this.breakpoints.find((b) => b.id !== undefined && b.id === changed?.id);
        if (bp) bp.verified = !!changed?.verified;
        break;
      }
      case 'output': {
        // The engine sends output for logpoint messages and for breakpoint conditions that failed. With only one of
        // the two kinds set, that says which it is; with both, only the engine's wording of a failed condition does.
        const logpoints = this.breakpoints.some((b) => b.log !== undefined);
        const conditions = this.breakpoints.some((b) => b.condition);
        for (const line of String(body.output ?? '').replace(/\r?\n$/, '').split(/\r?\n/)) {
          const failed = conditions && (!logpoints || CONDITION_ERROR.test(line));
          this.logs.appendLines([failed ? `WARNING:DEBUGGER: breakpoint condition failed: ${line}` : `INFO:DEBUGGER: ${line}`]);
        }
        break;
      }
      case 'terminated':
      case 'exited':
        this.closedReason ??= 'the engine ended the debug session';
        break;
    }
  }

  private requireOpen(): void {
    if (this.status === 'closed') throw new Error(`The Lua debugger is not connected (${this.closedReason ?? 'closed'}).`);
  }

  private requirePaused(): StopInfo {
    this.requireOpen();
    if (this.status !== 'paused' || !this.stop) throw new Error('Lua is running, not paused; use debug action=pause or wait for a breakpoint first.');
    return this.stop;
  }
}

function toVariable(v: DapBody): Variable {
  return {
    name: String(v.name ?? ''),
    value: String(v.value ?? ''),
    type: typeof v.type === 'string' ? v.type : undefined,
    ref: Number(v.variablesReference) || 0,
    named: typeof v.namedVariables === 'number' ? v.namedVariables : undefined,
    indexed: typeof v.indexedVariables === 'number' ? v.indexedVariables : undefined,
  };
}

/** 1-based numbers of the lines that hold Lua code, not only blanks and comments (strings count as code). */
export function linesWithCode(source: string): Set<number> {
  const lines = new Set<number>();
  const n = source.length;
  let line = 1;
  let i = 0;
  // Level of a long bracket ([[, [=[, …) opening at `at`, or -1.
  const longBracket = (at: number): number => {
    if (source[at] !== '[') return -1;
    let j = at + 1;
    while (source[j] === '=') j++;
    return source[j] === '[' ? j - at - 1 : -1;
  };
  // Skip a long string or comment opening at `at`; returns the index after it.
  const skipLong = (at: number, level: number, code: boolean): number => {
    const close = ']' + '='.repeat(level) + ']';
    const end = source.indexOf(close, at + level + 2);
    const stop = end < 0 ? n : end + close.length;
    for (let k = at; k < stop; k++) {
      if (source[k] === '\n') line++;
      else if (code && !/\s/.test(source[k]!)) lines.add(line);
    }
    return stop;
  };
  while (i < n) {
    const c = source[i]!;
    if (c === '\n') {
      line++;
      i++;
    } else if (c === ' ' || c === '\t' || c === '\r' || c === '\f' || c === '\v') {
      i++;
    } else if (c === '-' && source[i + 1] === '-') {
      const level = longBracket(i + 2);
      if (level >= 0) i = skipLong(i + 2, level, false);
      else while (i < n && source[i] !== '\n') i++;
    } else if (c === '[' && longBracket(i) >= 0) {
      i = skipLong(i, longBracket(i), true);
    } else if (c === '"' || c === "'") {
      lines.add(line);
      i++;
      while (i < n && source[i] !== c && source[i] !== '\n') {
        if (source[i] !== '\\') {
          i++;
          continue;
        }
        // An escaped line break continues the string on the next line.
        const crlf = source[i + 1] === '\r' && source[i + 2] === '\n';
        if (crlf || source[i + 1] === '\n') {
          line++;
          lines.add(line);
        }
        i += crlf ? 3 : 2;
      }
      if (source[i] === c) i++;
    } else {
      lines.add(line);
      i++;
    }
  }
  return lines;
}
