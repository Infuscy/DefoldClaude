import luaparse from 'luaparse';
import type * as z from 'zod/v4';
import { readBuiltin } from '../env/builtins.js';
import { locateDefold, type DefoldInstall } from '../env/locate.js';
import { normalizeProjectPath, type DefoldProject } from '../env/project.js';
import { readResourceText } from '../env/projectfs.js';
import { DapError } from '../runtime/dap.js';
import {
  DebugSession,
  DEBUGGER_MIN_VERSION,
  linesWithCode,
  versionAtLeast,
  type BreakpointSpec,
  type StackFrame,
  type Variable,
} from '../runtime/debugger.js';
import { DEBUGGER_PORT, getSession, isLocalEngine, isRunning, killSession, postToEngine, sleep, syncEditorConsole, type EngineSession } from '../runtime/engine.js';
import { compactLog, formatErrors, headTail, isNoise } from '../runtime/logs.js';
import { withLock } from '../runtime/processes.js';
import { encodeRunScript } from '../runtime/protobuf.js';
import { plural, requireInstall, requireProject, withBuildLock } from './common.js';
import { defineTool, type ToolContext } from './registry.js';
import { errorResult, textResult } from './result.js';
import { currentSession, launchHeadless, launchNotes, launchOptions } from './run.js';
import { debugInput } from './schemas.js';

type Args = z.output<typeof debugInput>;

const LUA_FILE = /\.(script|gui_script|render_script|lua)$/;
const MAX_VARIABLES = 60;
const MAX_MEMBERS = 50;
const MAX_STRING = 200;
const NEXT = 'Next: debug action=step_over, step_in, step_out or continue; evaluate expression=…; stack frame=N; detach lets the game run.';

export const debugTool = defineTool({
  name: 'debug',
  title: 'Debug Lua code',
  description:
    `Debug the game's Lua code with breakpoints (Defold ${DEBUGGER_MIN_VERSION}+ debug engines): pause at a line or at an uncaught Lua error, read the call stack and the variables (locals, upvalues, self), evaluate Lua in the paused frame, step over/in/out, continue and detach. ` +
    'start builds and launches the headless engine with the breakpoints set before any script runs (init included); attach adds the debugger to the game already running (started with run, by the Defold editor, or attached with run action=attach). ' +
    'Each pause report shows where Lua stopped, the stack and the variables of the top frame. While Lua is paused the whole engine is frozen: screenshot, input, inspect and reload wait for continue or detach. ' +
    'Use it when logs and print tracing do not explain a wrong value, branch or error.',
  inputSchema: debugInput,
  annotations: { readOnlyHint: false },
  async handler(args, ctx) {
    const project = requireProject(args.project);
    switch (args.action) {
      // Like the run actions, these go one at a time per project (and start also takes the build lock).
      case 'start':
        return withLock(`run:${project.root}`, () => start(project, args, ctx));
      case 'attach':
        return withLock(`run:${project.root}`, () => attach(project, args, ctx));
      case 'detach':
        return withLock(`run:${project.root}`, () => detach(project));
      default:
        return control(project, args, ctx);
    }
  },
});

function noDebugger(version: string | undefined): string {
  return (
    `Defold ${version} has no Lua debugger: breakpoints need Defold ${DEBUGGER_MIN_VERSION} or later, whose debug and headless engines include one. ` +
    'Update Defold, or trace with print() and the logs tool.'
  );
}

async function start(project: DefoldProject, args: Args, ctx: ToolContext) {
  const install = requireInstall();
  if (!versionAtLeast(install.version, DEBUGGER_MIN_VERSION)) return errorResult(noDebugger(install.version));
  const { specs, warnings } = await resolveBreakpoints(project, args.breakpoints ?? [], install);
  const launch = launchOptions(project, args.collection, args.config);
  const launched = await withBuildLock(project, () => launchHeadless(project, launch, ctx.signal, ctx.progress, { debug: true }));
  if ('content' in launched) return launched;
  const { session, from } = launched;

  await ctx.progress('Attaching the Lua debugger');
  const deadline = Date.now() + 15_000;
  while (!session.debuggerPort && !session.exited && Date.now() < deadline) await sleep(50);
  const port = session.debuggerPort;
  if (!port) {
    const what = session.exited
      ? `The engine exited (code ${session.exited.code ?? '?'}) before its Lua debugger started.`
      : `The engine did not start its Lua debugger within 15 s (no "Lua DAP debugger listening" line), so it was stopped. Breakpoints need a Defold ${DEBUGGER_MIN_VERSION}+ debug engine.`;
    await killSession(session);
    return errorResult(`${what}\n\n${logSection(session, from, 'since start')}`);
  }
  let dbg: DebugSession;
  try {
    dbg = await DebugSession.attach({ host: '127.0.0.1', port, logs: session.logs, breakpoints: specs, breakOnError: args.break_on_error ?? true });
  } catch (err) {
    // The engine runs no script until a debugger has configured it: do not leave it waiting.
    await killSession(session);
    return errorResult(`Could not attach the Lua debugger on port ${port}: ${(err as Error).message}\nThe engine was stopped.`);
  }
  session.debug = dbg;
  const outcome = await dbg.waitForStop(0, args.wait_seconds * 1000, () => !!session.exited || ctx.signal.aborted);
  const header = [`Started headless with the Lua debugger (${session.exe}; debugger port ${port}).`, launchNotes(launch), ...warnings];
  return outcomeReport(session, dbg, outcome, { header, from, scope: 'since start', args });
}

async function attach(project: DefoldProject, args: Args, ctx: ToolContext) {
  const session = await currentSession(project);
  if (!isRunning(session)) {
    return errorResult('No game is running for this project. debug action=start launches it with the debugger; or start it with run action=start, then attach.');
  }
  const install = locateDefold().install;
  const { specs, warnings } = await resolveBreakpoints(project, args.breakpoints ?? [], install);
  const existing = session.debug instanceof DebugSession && !session.debug.closed ? session.debug : undefined;
  if (existing) {
    if (args.breakpoints) await existing.setBreakpoints(specs);
    if (args.break_on_error !== undefined) await existing.setBreakOnError(args.break_on_error);
    const state = existing.paused ? await stopReport(existing, 0, args.depth) : breakpointLines(existing).join('\n');
    return textResult([`The Lua debugger is already attached (${existing.host}:${existing.port}).`, ...warnings, state].join('\n\n'));
  }
  // Engines started here or by the editor are the installed version; an attached one may be another build.
  if (session.backend !== 'attached' && install && !versionAtLeast(install.version, DEBUGGER_MIN_VERSION)) return errorResult(noDebugger(install.version));

  const host = args.host ?? (session.serviceUrl ? new URL(session.serviceUrl).hostname.replace(/^\[|\]$/g, '') : '127.0.0.1');
  const from = session.logs.cursor;
  let port = args.port ?? session.debuggerPort;
  if (!port) {
    if (!session.serviceUrl) return errorResult('The engine service of this game is unknown, so the debugger cannot be started in it. Pass port= of a Lua debugger that listens.');
    await ctx.progress('Starting the Lua debugger in the running game');
    const started = await startListener(session, !isLocalEngine(session));
    if ('error' in started) return errorResult(started.error);
    port = started.port;
  }
  let dbg: DebugSession;
  try {
    dbg = await DebugSession.attach({ host, port, logs: session.logs, breakpoints: specs, breakOnError: args.break_on_error ?? true });
  } catch (err) {
    return errorResult(`Could not attach the Lua debugger at ${host}:${port}: ${(err as Error).message}`);
  }
  session.debug = dbg;
  if (!args.host) session.debuggerPort = port;
  // From 0: a breakpoint in code that runs every frame can stop Lua before attach has even returned.
  const outcome = await dbg.waitForStop(0, args.wait_seconds * 1000, () => !!session.exited || ctx.signal.aborted);
  const header = [`Attached the Lua debugger to the running game (${host}:${port}).`, ...warnings];
  return outcomeReport(session, dbg, outcome, { header, from, scope: 'since attaching', args });
}

/**
 * Start the debugger listener in a running game through the engine service's run_script (Lua that calls
 * debugger.start), and read the port it picked from the game's log.
 */
async function startListener(session: EngineSession, remote: boolean): Promise<{ port: number } | { error: string }> {
  const before = session.logs.cursor;
  // A game on another device must listen on its network interfaces; locally the default address (localhost) is kept.
  const lua = [
    'if not (debugger and debugger.start) then',
    '  print("Lua DAP debugger unavailable: this engine has no debugger module")',
    'else',
    `  local ok, port = pcall(debugger.start, 0${remote ? ', "0.0.0.0"' : ''})`,
    '  print(ok and ("Lua DAP debugger port: " .. port) or ("Lua DAP debugger unavailable: " .. tostring(port)))',
    'end',
  ].join('\n');
  try {
    await postToEngine(session, '@system/run_script', encodeRunScript(lua, '/_defold_mcp/start_debugger.lua'));
  } catch (err) {
    return { error: `Could not start the Lua debugger in the game: ${(err as Error).message}` };
  }
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && !session.exited) {
    if (session.backend === 'editor') await syncEditorConsole(session).catch(() => {});
    for (const { text } of session.logs.query({ after: before, max: Number.POSITIVE_INFINITY }).lines) {
      const m = DEBUGGER_PORT.exec(text);
      if (m) return { port: Number(m[1]) };
      const u = /Lua DAP debugger unavailable: (.*)/.exec(text);
      if (u) {
        return {
          error: `The running engine has no usable Lua debugger (${u[1]}). It needs a Defold ${DEBUGGER_MIN_VERSION}+ debug build; release and HTML5 builds have none.`,
        };
      }
    }
    await sleep(100);
  }
  if (session.exited) return { error: 'The game exited.' };
  return {
    error:
      session.backend === 'attached' && !session.logSocket
        ? 'The debugger was asked to start, but without a log stream from this game its port is unknown. Pass port= (restart the game with --config=debugger.enabled=1 --config=debugger.port=8172 to fix it).'
        : 'The game did not report a Lua debugger port within 10 s. Its engine may predate the debugger: check the Defold version it was built with.',
  };
}

async function detach(project: DefoldProject) {
  const session = getSession(project.root);
  const dbg = session?.debug;
  if (!session || !dbg || dbg.closed) return textResult('No Lua debugger is attached; nothing to detach.');
  const paused = dbg.paused;
  await dbg.detach();
  const after = session.exited ? 'The game has exited.' : 'The game keeps running (run action=stop stops it); debug action=attach reconnects.';
  return textResult(`Detached the Lua debugger${paused ? ' and resumed the game' : ''}. ${after}`);
}

async function control(project: DefoldProject, args: Args, ctx: ToolContext) {
  const session = getSession(project.root);
  const dbg = session?.debug instanceof DebugSession ? session.debug : undefined;
  if (!session || !dbg) {
    return errorResult('No Lua debugger is attached. debug action=start launches the game with breakpoints; debug action=attach adds the debugger to the running game.');
  }
  if (dbg.closed) {
    const next = session.exited ? 'The game has exited; debug action=start launches it again.' : 'debug action=attach reconnects.';
    return errorResult(`The Lua debugger is not connected (${dbg.closedReason ?? 'closed'}). ${next}`);
  }
  const from = session.logs.cursor;
  const abort = () => !!session.exited || ctx.signal.aborted;
  const waitMs = args.wait_seconds * 1000;
  switch (args.action) {
    case 'breakpoints': {
      if (args.breakpoints === undefined && args.break_on_error === undefined) {
        return errorResult('action=breakpoints needs breakpoints (the complete list; [] clears all) or break_on_error.');
      }
      const warnings: string[] = [];
      if (args.breakpoints) {
        const resolved = await resolveBreakpoints(project, args.breakpoints, locateDefold().install);
        warnings.push(...resolved.warnings);
        await dbg.setBreakpoints(resolved.specs);
      }
      if (args.break_on_error !== undefined) await dbg.setBreakOnError(args.break_on_error);
      const state = dbg.paused ? `Lua is paused at ${dbg.stopSummary()}.` : 'Lua is running.';
      return textResult([...warnings, breakpointLines(dbg).join('\n'), state].join('\n\n'));
    }
    case 'continue':
    case 'step_over':
    case 'step_in':
    case 'step_out': {
      if (!dbg.paused) return errorResult(`Lua is running, not paused, so there is nothing to ${args.action === 'continue' ? 'continue' : 'step'}. debug action=wait waits for a breakpoint; pause stops it.`);
      const command = ({ continue: 'continue', step_over: 'next', step_in: 'stepIn', step_out: 'stepOut' } as const)[args.action];
      const after = await dbg.resume(command);
      const outcome = await dbg.waitForStop(after, waitMs, abort);
      return outcomeReport(session, dbg, outcome, { from, scope: args.action === 'continue' ? 'since continuing' : 'during the step', args, stepped: args.action !== 'continue' });
    }
    case 'pause': {
      if (dbg.paused) return textResult(await stopReport(dbg, 0, args.depth));
      const after = await dbg.pause();
      const outcome = await dbg.waitForStop(after, waitMs, abort);
      return outcomeReport(session, dbg, outcome, { from, scope: 'since the pause request', args, pauseRequested: true });
    }
    case 'wait': {
      if (dbg.paused) return textResult(await stopReport(dbg, 0, args.depth));
      const outcome = await dbg.waitForStop(dbg.stops, waitMs, abort);
      return outcomeReport(session, dbg, outcome, { from, scope: 'while waiting', args });
    }
    case 'stack': {
      if (!dbg.paused) return textResult(['Lua is running, not paused: there is no stack to show. debug action=pause or wait stops it.', breakpointLines(dbg).join('\n')].join('\n\n'));
      const frames = await dbg.stack();
      if (args.frame >= Math.max(frames.length, 1)) return errorResult(noFrame(args.frame, frames));
      return textResult(await stopReport(dbg, args.frame, args.depth));
    }
    case 'evaluate':
      return evaluate(dbg, args);
    default:
      return errorResult(`Unknown action ${args.action}.`);
  }
}

async function evaluate(dbg: DebugSession, args: Args) {
  const expression = args.expression?.trim();
  if (!expression) return errorResult('action=evaluate needs expression, e.g. "self.velocity" or "#self.enemies".');
  if (!dbg.paused) return errorResult('Lua is running: evaluate needs a paused frame. Pause first (a breakpoint, debug action=pause or wait).');
  const frames = await dbg.stack();
  const frame = frames[args.frame];
  if (frames.length && !frame) return errorResult(noFrame(args.frame, frames));
  let result;
  try {
    result = await dbg.evaluate(expression, frame?.id);
  } catch (err) {
    if (err instanceof DapError) return errorResult(`${expression}: ${err.message}`);
    throw err;
  }
  const where = frame ? `in frame #${args.frame} (${frameText(frame)})` : 'in the global scope';
  const lines: string[] = [];
  if (result.resultCount && result.resultCount > 1) {
    lines.push(`${expression} → ${result.resultCount} values:`);
    for (const value of await dbg.variables(result.ref)) lines.push(...(await renderVariable(dbg, value, 1, args.depth)));
  } else {
    // "→", not "=": the expression can itself be an assignment (statements return nil).
    lines.push(...(await renderVariable(dbg, result, 0, args.depth, ' → ')));
  }
  lines.push(`(evaluated ${where}; assignments and calls take effect)`);
  return textResult(lines.join('\n'));
}

function noFrame(index: number, frames: StackFrame[]): string {
  return frames.length ? `There is no frame #${index}: the stack has ${plural(frames.length, 'frame')} (#0–#${frames.length - 1}).` : 'The paused thread has no Lua frames.';
}

interface ReportOptions {
  header?: string[];
  from: number;
  scope: string;
  args: Args;
  pauseRequested?: boolean;
  stepped?: boolean;
}

/** What happened while waiting for Lua to pause, followed by the log written meanwhile. */
async function outcomeReport(session: EngineSession, dbg: DebugSession, outcome: Awaited<ReturnType<DebugSession['waitForStop']>>, o: ReportOptions) {
  const parts = [...(o.header ?? [])];
  if (session.exited) {
    parts.push(`The game exited (code ${session.exited.code ?? '?'}).`);
  } else if (outcome === 'stopped') {
    try {
      parts.push(await stopReport(dbg, 0, o.args.depth));
    } catch (err) {
      parts.push(`Lua paused (${dbg.stop?.reason ?? '?'}), but the stack could not be read: ${(err as Error).message}`);
    }
  } else if (outcome === 'closed') {
    parts.push(`The Lua debugger disconnected (${dbg.closedReason ?? 'closed'}). debug action=attach reconnects.`);
  } else if (outcome === 'aborted') {
    parts.push('Cancelled while waiting for Lua to pause.');
  } else {
    const waited = `${o.args.wait_seconds} s`;
    const running = o.pauseRequested
      ? `Pause requested, but no Lua code ran within ${waited}: Lua pauses at the next line it runs. debug action=wait waits for it.`
      : o.stepped
        ? `The step left the callback and no Lua code ran again within ${waited}; Lua pauses at the next line that runs. debug action=wait waits for it.`
        : `Lua is running: nothing paused within ${waited}.`;
    parts.push(running, breakpointLines(dbg).join('\n'));
    if (!o.pauseRequested && !o.stepped) {
      parts.push(
        dbg.breakpoints.length
          ? 'Next: make the game run that code (input, or wait for it), then debug action=wait; debug action=pause stops wherever Lua runs next.'
          : 'Next: debug action=breakpoints sets breakpoints; debug action=pause stops wherever Lua runs next.',
      );
    }
  }
  parts.push(logSection(session, o.from, o.scope));
  return textResult(parts.filter(Boolean).join('\n\n'));
}

function logSection(session: EngineSession, from: number, scope: string): string {
  const lines = session.logs.query({ after: from, max: Number.POSITIVE_INFINITY }).lines.filter((l) => !isNoise(l.text));
  const shown = headTail(compactLog(lines, { tracebacks: false }), 15, 25);
  return [
    formatErrors(session.logs.errors(from), { scope }),
    shown.length ? `Log ${scope} (${plural(lines.length, 'line')}):\n${shown.join('\n')}` : '',
    `Log cursor: ${session.logs.cursor}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

function breakpointLines(dbg: DebugSession): string[] {
  const errors = `uncaught Lua errors ${dbg.breakOnError ? 'also pause' : 'do not pause'}`;
  if (!dbg.breakpoints.length) return [`No breakpoints; ${errors}.`];
  return [
    `Breakpoints (${dbg.breakpoints.length}; ${errors}):`,
    ...dbg.breakpoints.map((b) => `  ${describeBreakpoint(b)}: ${b.error ? `rejected (${b.error})` : b.verified ? 'ready' : 'pending (that line has not been seen running yet)'}`),
  ];
}

function describeBreakpoint(b: BreakpointSpec): string {
  return `${b.path}:${b.line}${b.condition ? ` if ${b.condition}` : ''}${b.hitCount ? ` on visit ${b.hitCount}` : ''}${b.log !== undefined ? ` log "${b.log}"` : ''}`;
}

/** Where Lua paused and why, the stack, and the variables of one frame. */
async function stopReport(dbg: DebugSession, frameIndex: number, depth: number): Promise<string> {
  const stop = dbg.stop;
  if (!stop) return 'Lua is running.';
  const frames = await dbg.stack();
  const top = frames[0];
  const at = top ? frameText(top) : 'a place without Lua frames';
  let headline: string;
  switch (stop.reason) {
    case 'breakpoint': {
      const hit = dbg.breakpoints.find((b) => b.id !== undefined && stop.breakpointIds.includes(b.id));
      headline = `Paused at a breakpoint: ${at}${hit && (hit.condition || hit.hitCount) ? ` (${describeBreakpoint(hit).slice(`${hit.path}:${hit.line} `.length)})` : ''}.`;
      break;
    }
    case 'step':
      headline = `Stepped to ${at}.`;
      break;
    case 'exception':
      headline = `Paused on an uncaught Lua error at ${at}, before it unwinds the stack:\n  ${stop.text ?? '(no message)'}\nContinuing lets the engine report the error as usual.`;
      break;
    case 'pause':
      headline = `Paused at ${at}.`;
      break;
    case 'entry':
      headline = `Paused on entry at ${at}.`;
      break;
    default:
      headline = `Paused (${stop.reason}) at ${at}.`;
  }
  const lines = [headline];
  if (frames.length) {
    lines.push('', 'Stack:', ...frames.map((f, i) => `  #${i} ${frameText(f)}`));
    const deeper = (dbg.totalFrames ?? frames.length) - frames.length;
    if (deeper > 0) lines.push(`  … ${plural(deeper, 'deeper frame')} not shown`);
    const frame = frames[frameIndex];
    if (frame) lines.push('', ...(await frameVariables(dbg, frame, frameIndex, depth)));
  }
  lines.push('', NEXT);
  return lines.join('\n');
}

function frameText(f: StackFrame): string {
  const where = f.path ? `${f.path}:${f.line}` : 'native code';
  // The engine names a frame after its function when Lua knows the name; callbacks the engine calls (init, update, …)
  // show what kind of code it is instead.
  if (f.name === 'main') return `${where} (main chunk)`;
  return ['Lua', 'C', '?', '', 'tail'].includes(f.name) ? where : `${where} in ${f.name}`;
}

async function frameVariables(dbg: DebugSession, frame: StackFrame, index: number, depth: number): Promise<string[]> {
  const out: string[] = [];
  for (const scope of await dbg.scopes(frame.id)) {
    if (scope.expensive) continue; // globals: evaluate a name to read one
    const vars = await dbg.variables(scope.ref);
    if (!vars.length) {
      if (scope.name === 'Locals') out.push(`Locals of #${index}: none`);
      continue;
    }
    out.push(`${scope.name} of #${index}:`);
    for (const v of vars.slice(0, MAX_VARIABLES)) out.push(...(await renderVariable(dbg, v, 1, v.name === 'self' ? depth : 0)));
    if (vars.length > MAX_VARIABLES) out.push(`  … ${vars.length - MAX_VARIABLES} more`);
  }
  return out;
}

async function renderVariable(dbg: DebugSession, v: Variable, indent: number, depth: number, separator = ' = '): Promise<string[]> {
  const pad = '  '.repeat(indent);
  const lines = [`${pad}${v.name}${separator}${formatValue(v)}`];
  if (!v.ref || depth <= 0) return lines;
  let members: Variable[];
  try {
    members = await dbg.variables(v.ref, MAX_MEMBERS);
  } catch (err) {
    lines.push(`${pad}  (members unavailable: ${(err as Error).message})`);
    return lines;
  }
  for (const m of sortMembers(members)) lines.push(...(await renderVariable(dbg, m, indent + 1, depth - 1)));
  const total = (v.named ?? 0) + (v.indexed ?? 0);
  if (total > members.length) lines.push(`${pad}  … ${total - members.length} more (evaluate a narrower expression to see them)`);
  return lines;
}

/** Array items in index order, then fields by name (the engine lists them in Lua's table order). */
function sortMembers(members: Variable[]): Variable[] {
  const index = (name: string) => {
    const m = /^\[(-?\d+(?:\.\d+)?)\]$/.exec(name);
    return m ? Number(m[1]) : undefined;
  };
  return [...members].sort((a, b) => {
    const ia = index(a.name);
    const ib = index(b.name);
    if (ia !== undefined && ib !== undefined) return ia - ib;
    if (ia !== undefined) return -1;
    if (ib !== undefined) return 1;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
}

function formatValue(v: Variable): string {
  let value = v.value;
  if (v.type === 'number' && /^-?\d/.test(value) && Number.isFinite(Number(value))) {
    value = String(Number(value)); // the engine prints 17 significant digits (0.1 → 0.10000000000000001)
  } else if (v.type === 'string' && value.length > MAX_STRING) {
    value = `${value.slice(0, MAX_STRING)}…" (${value.length} characters)`;
  }
  if (!v.ref || (v.named === undefined && v.indexed === undefined)) return value;
  const size = [v.indexed ? plural(v.indexed, 'item') : '', v.named ? plural(v.named, 'field') : ''].filter(Boolean).join(', ');
  return `${value} (${size || 'empty'})`;
}

/** Check breakpoint paths and lines against the project files; lines without code get a warning. */
async function resolveBreakpoints(
  project: DefoldProject,
  list: NonNullable<Args['breakpoints']>,
  install: DefoldInstall | undefined,
): Promise<{ specs: BreakpointSpec[]; warnings: string[] }> {
  const specs: BreakpointSpec[] = [];
  const warnings: string[] = [];
  const code = new Map<string, Set<number>>();
  for (const b of list) {
    const { resource } = normalizeProjectPath(project, b.path);
    const where = `${resource}:${b.line}`;
    if (!LUA_FILE.test(resource)) throw new Error(`Breakpoint ${where}: breakpoints go in Lua code (.script, .gui_script, .render_script or .lua files).`);
    let lines = code.get(resource);
    if (!lines) {
      let text: string;
      try {
        text = (await readResourceText(project, resource, install ? (r) => readBuiltin(install, r) : undefined)).text;
      } catch {
        throw new Error(`Breakpoint ${where}: ${resource} does not exist.`);
      }
      lines = linesWithCode(text);
      code.set(resource, lines);
    }
    if (b.condition !== undefined && b.condition.trim()) checkExpression(b.condition, `Breakpoint ${where}: condition`);
    if (!lines.has(b.line)) {
      const before = [...lines].filter((l) => l < b.line).pop();
      const after = [...lines].find((l) => l > b.line);
      const nearby = [before, after].filter((l) => l !== undefined).join(' and ');
      warnings.push(
        `Warning: ${where} holds no code (blank, a comment or past the end), so it can never be hit.${nearby ? ` Nearest lines with code: ${nearby}.` : ''}`,
      );
    }
    specs.push({ path: resource, line: b.line, condition: b.condition?.trim() || undefined, hitCount: b.hit_count, log: b.log });
  }
  return { specs, warnings };
}

function checkExpression(expression: string, what: string): void {
  try {
    luaparse.parse(`return (${expression})`, { luaVersion: 'LuaJIT' });
  } catch (err) {
    throw new Error(`${what} "${expression}" is not a Lua expression: ${(err as Error).message}`);
  }
}

