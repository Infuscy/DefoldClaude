import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { DefoldInstall } from '../env/locate.js';
import type { DefoldProject } from '../env/project.js';
import { logDebug } from '../util/log.js';
import { AGENT_BUILD_DIR, resolveEngineBinary } from './enginebin.js';
import { editorConsole, type EditorConnection } from './editor.js';
import { onShutdown } from './lifecycle.js';
import { connectLogService, engineInfo, type EngineInfo } from './logservice.js';
import { LogBuffer } from './logs.js';
import { killTree, readLines, registerEngine, unregisterEngine } from './processes.js';
import { encodeExit, encodeReloadBatches, encodeResize } from './protobuf.js';
import { addRuntimeSummaryProvider } from './state.js';

export interface EngineSession {
  projectRoot: string;
  /** bob = launched here headless, editor = launched by the Defold editor, attached = started elsewhere (device, bundle). */
  backend: 'bob' | 'editor' | 'attached';
  child?: ChildProcess;
  pid?: number;
  exe?: string;
  serviceUrl?: string;
  logs: LogBuffer;
  startedAt: number;
  exited?: { code: number | null; signal: string | null };
  editor?: EditorConnection;
  /** TCP log stream of an attached engine. */
  logSocket?: net.Socket;
  /** Number of editor console lines already copied into `logs`. */
  consoleSeen: number;
  /** Last console line copied; if it changes position the editor cleared/replaced the console (it does on each run). */
  consoleTail?: string;
  /** Extra `--config=key=value` overrides a headless engine was started with (reused by restart). */
  launchConfig?: string[];
  /** Content hashes of build/agent outputs, used to find what changed for hot reload. */
  manifest?: Map<string, FileStamp>;
  /** Port of the engine's Lua debugger (DAP) listener, once it printed one. */
  debuggerPort?: number;
  /** The Lua debugger connected to this engine (debug tool). */
  debug?: EngineDebugger;
}

/** A Lua debugger connected to an engine (implemented in debugger.ts). */
export interface EngineDebugger {
  /** Stopped at a breakpoint, step or error: the engine runs no frames and answers no requests until it resumes. */
  readonly paused: boolean;
  readonly closed: boolean;
  /** Where Lua is paused, e.g. "/main/player.script:12 (breakpoint)". */
  stopSummary(): string;
  /** Disconnect; the engine resumes and keeps running. */
  detach(): Promise<void>;
}

interface FileStamp {
  size: number;
  mtimeMs: number;
  hash: string;
}

const sessions = new Map<string, EngineSession>();

export function getSession(projectRoot: string): EngineSession | undefined {
  return sessions.get(projectRoot);
}

export function isRunning(s: EngineSession | undefined): s is EngineSession {
  return !!s && !s.exited;
}

/**
 * False for an engine attached on another machine or device: its window and the files it writes are out of reach.
 * Engines started here or by the editor always run on this machine.
 */
export function isLocalEngine(session: EngineSession): boolean {
  if (session.backend !== 'attached') return true;
  if (!session.serviceUrl) return false;
  const host = new URL(session.serviceUrl).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host === '::1' || /^127\./.test(host)) return true;
  // Attached through the address of one of this machine's own network interfaces.
  return Object.values(os.networkInterfaces()).some((list) => list?.some((i) => i.address.toLowerCase() === host));
}

/** The line a debug engine prints once its service (reload, scene graph, commands) listens. */
const SERVICE_PORT = /Engine service started on port (\d+)/;
/** The line a 1.14.1+ debug engine prints when its Lua debugger listens (the editor matches the same text). */
export const DEBUGGER_PORT = /Lua DAP debugger (?:listening on [^\s]+:|port: )(\d+)/;

/** Command-line overrides that start the Lua debugger on a free port and hold scripts until a client configured it. */
const DEBUGGER_CONFIG = ['debugger.enabled=1', 'debugger.port=0', 'debugger.wait=1'];

function debuggerAttached(session: EngineSession): boolean {
  return !!session.debug && !session.debug.closed;
}

/** Why the engine cannot answer right now: it is paused in the Lua debugger. Undefined when it can. */
export function pausedInDebugger(session: EngineSession): string | undefined {
  if (!session.debug?.paused) return undefined;
  return (
    `The game is paused in the Lua debugger at ${session.debug.stopSummary()}: the engine runs no frames and answers no requests until it resumes. ` +
    'Use debug action=continue (or a step) to resume, or debug action=detach to let it run.'
  );
}

/** Make `session` the project's current one, closing the log stream and debugger of the one it replaces. */
function setSession(session: EngineSession): void {
  const old = sessions.get(session.projectRoot);
  if (old && old !== session) {
    closeLogStream(old);
    void old.debug?.detach().catch(() => {});
  }
  sessions.set(session.projectRoot, session);
}

/** Close an attached engine's log stream on purpose (its close handler then stays quiet). */
function closeLogStream(session: EngineSession): void {
  const socket = session.logSocket;
  session.logSocket = undefined;
  socket?.destroy();
}

addRuntimeSummaryProvider(() => {
  const running = [...sessions.values()].filter((s) => !s.exited);
  if (!running.length) return undefined;
  return {
    text:
      'Running games:\n' +
      running
        .map((s) => {
          const debug = debuggerAttached(s) ? `, Lua debugger attached${s.debug!.paused ? `, paused at ${s.debug!.stopSummary()}` : ''}` : '';
          return `  ${s.projectRoot} via ${s.backend}${s.serviceUrl ? ` (engine service ${s.serviceUrl})` : ''}${s.pid ? ` pid ${s.pid}` : ''}${debug}`;
        })
        .join('\n'),
  };
});

onShutdown(async () => {
  for (const s of sessions.values()) if (s.backend === 'bob' && !s.exited) await stopSession(s);
});

/**
 * Launch dmengine on the headless build output (build/agent). The caller builds first. With `debug`, the engine starts
 * its Lua debugger on a free port (debuggerPort, once printed) and runs no script until a client configured it.
 */
export async function startHeadless(
  install: DefoldInstall,
  project: DefoldProject,
  launchConfig: string[] = [],
  options: { debug?: boolean } = {},
): Promise<EngineSession> {
  const existing = sessions.get(project.root);
  if (existing && !existing.exited) await stopSession(existing);

  const exe = await resolveEngineBinary(install, project.root);
  // Debugger flags stay out of launchConfig: a later run action=restart starts the game without the debugger.
  const overrides = [...launchConfig, ...(options.debug ? DEBUGGER_CONFIG : [])].map((kv) => `--config=${kv}`);
  const args = [`--config=resource.uri=${AGENT_BUILD_DIR}`, '--config=display.focus_on_show=0', ...overrides, `${AGENT_BUILD_DIR}/game.projectc`];
  const child = spawn(exe, args, {
    cwd: project.root,
    env: { ...process.env, DM_SERVICE_PORT: 'dynamic', DM_QUIT_ON_ESC: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const session: EngineSession = {
    projectRoot: project.root,
    backend: 'bob',
    child,
    pid: child.pid,
    exe,
    logs: existing?.logs ?? new LogBuffer(),
    startedAt: Date.now(),
    consoleSeen: 0,
    launchConfig,
    manifest: existing?.manifest,
  };
  session.logs.appendLines([`--- engine started ${new Date().toISOString()} (${path.basename(exe)}) ---`]);
  setSession(session);
  registerEngine(child, exe, project.root);

  // Whole lines only: a chunk of output can end in the middle of the line that announces the service port.
  const onLine = (line: string) => {
    session.logs.appendLines([line]);
    if (!session.serviceUrl) {
      const m = SERVICE_PORT.exec(line);
      if (m) session.serviceUrl = `http://127.0.0.1:${m[1]}`;
    }
    const d = DEBUGGER_PORT.exec(line);
    if (d) session.debuggerPort = Number(d[1]);
  };
  const output = [readLines(child.stdout, onLine), readLines(child.stderr, onLine)];
  child.on('exit', (code, signal) => {
    for (const stream of output) stream.flush();
    session.exited = { code, signal };
    session.logs.appendLines([`--- engine exited with code ${code}${signal ? ` (${signal})` : ''} ---`]);
    unregisterEngine(child.pid);
  });
  child.on('error', (err) => {
    session.exited = { code: null, signal: null };
    session.logs.appendLines([`--- failed to start engine: ${err.message} ---`]);
  });

  // Wait for the engine service so reload/inspect work right away.
  const deadline = Date.now() + 20_000;
  while (!session.serviceUrl && !session.exited && Date.now() < deadline) await sleep(100);
  return session;
}

/** Track a game the editor launched (we know its engine service URL). */
export function attachEditorSession(
  project: DefoldProject,
  editor: EditorConnection,
  serviceUrl: string | undefined,
  consoleSeen: number,
  consoleTail?: string,
): EngineSession {
  const existing = sessions.get(project.root);
  const session: EngineSession = {
    projectRoot: project.root,
    backend: 'editor',
    serviceUrl,
    editor,
    logs: existing?.logs ?? new LogBuffer(),
    startedAt: Date.now(),
    consoleSeen,
    consoleTail,
  };
  setSession(session);
  return session;
}

/**
 * Track a debug engine started outside this plugin and the editor (a device, a debug bundle, a dmengine started by
 * hand) by its engine service address, and stream its log. Only lines logged after connecting are captured.
 */
export async function attachExternalSession(
  project: DefoldProject,
  host: string,
  port: number,
): Promise<{ session: EngineSession; info: EngineInfo; logPort?: number; logError?: string }> {
  const serviceUrl = `http://${host.includes(':') ? `[${host}]` : host}:${port}`;
  if (!(await pingEngine(serviceUrl))) {
    throw new Error(
      `No Defold engine service answers at ${serviceUrl}. Only debug builds run it; it listens on port 8001 unless the engine ` +
        `printed another one ("Engine service started on port N"). For a device, use its IP address on the same network.`,
    );
  }
  const info = await engineInfo(serviceUrl).catch((): EngineInfo => ({}));
  const existing = sessions.get(project.root);
  if (existing?.backend === 'bob' && isRunning(existing) && existing.serviceUrl !== serviceUrl) await stopSession(existing);
  const session: EngineSession = {
    projectRoot: project.root,
    backend: 'attached',
    serviceUrl,
    logs: existing?.logs ?? new LogBuffer(),
    startedAt: Date.now(),
    consoleSeen: 0,
  };
  session.logs.appendLines([`--- attached to ${serviceUrl} ${new Date().toISOString()} ---`]);
  setSession(session);

  const logPort = Number(info.log_port);
  if (!logPort) return { session, info, logError: 'the engine service did not report a log port' };
  try {
    session.logSocket = await connectLogService(host, logPort, session.logs, () => {
      if (!session.logSocket) return;
      void pingEngine(serviceUrl).then((alive) => {
        session.logs.appendLines([alive ? '--- log stream closed (the engine still answers) ---' : '--- engine stopped (log stream closed) ---']);
        if (!alive) session.exited ??= { code: null, signal: null };
      });
    });
    return { session, info, logPort };
  } catch (err) {
    return { session, info, logPort, logError: (err as Error).message };
  }
}

/** Copy new editor console lines into the session log buffer. */
export async function syncEditorConsole(session: EngineSession): Promise<void> {
  if (session.backend !== 'editor' || !session.editor) return;
  const { lines } = await editorConsole(session.editor);
  const replaced =
    lines.length < session.consoleSeen ||
    (session.consoleSeen > 0 && session.consoleTail !== undefined && lines[session.consoleSeen - 1] !== session.consoleTail);
  if (replaced) session.consoleSeen = 0; // the editor clears the console when it launches a game
  session.logs.appendLines(lines.slice(session.consoleSeen));
  session.consoleSeen = lines.length;
  session.consoleTail = lines[lines.length - 1];
  // A connected debugger means the engine is alive, even while it is paused and answers no pings.
  if (session.serviceUrl && !debuggerAttached(session) && !(await pingEngine(session.serviceUrl))) session.exited ??= { code: null, signal: null };
}

/** Find the engine service of a game the user started from the editor (from its console output). */
export async function discoverEditorTarget(editor: EditorConnection): Promise<{ serviceUrl?: string }> {
  const { lines } = await editorConsole(editor);
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = SERVICE_PORT.exec(lines[i]!);
    if (m) {
      const url = `http://127.0.0.1:${m[1]}`;
      if (await pingEngine(url)) return { serviceUrl: url };
      break;
    }
  }
  return {};
}

export async function pingEngine(serviceUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${serviceUrl}/ping`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

export async function postToEngine(session: EngineSession, target: string, body: Buffer = Buffer.alloc(0)): Promise<string> {
  if (!session.serviceUrl) throw new Error('The engine service URL is unknown (is the game running a debug build?).');
  const res = await fetch(`${session.serviceUrl}/post/${target}`, { method: 'POST', body, signal: AbortSignal.timeout(5000) });
  const text = await res.text();
  if (!res.ok) throw new Error(`Engine rejected ${target}: HTTP ${res.status} ${text}`);
  return text.trim();
}

export async function stopSession(session: EngineSession): Promise<void> {
  if (session.exited) return;
  // A paused engine cannot process the exit message: detach first, which resumes it.
  if (session.debug) await session.debug.detach().catch((err) => logDebug('debugger detach failed', err));
  try {
    if (session.serviceUrl) await postToEngine(session, '@system/exit', encodeExit(0));
  } catch (err) {
    logDebug('exit message failed', err);
  }
  if (session.child) {
    const deadline = Date.now() + 4000;
    while (!session.exited && Date.now() < deadline) await sleep(100);
    if (!session.exited) {
      await killTree(session.child.pid);
      await sleep(300);
      session.exited ??= { code: null, signal: 'SIGKILL' };
      unregisterEngine(session.child.pid);
    }
  } else {
    // An attached engine is gone once its log stream closes; otherwise give the editor's game a moment to quit.
    const deadline = Date.now() + (session.logSocket ? 4000 : 500);
    while (!session.exited && Date.now() < deadline) await sleep(100);
    session.exited ??= { code: 0, signal: null };
    closeLogStream(session);
  }
}

/** Kill an engine this server started without asking it to exit (it may be blocked, e.g. waiting for a debugger). */
export async function killSession(session: EngineSession): Promise<void> {
  if (session.exited || !session.child) return;
  await killTree(session.child.pid);
  const deadline = Date.now() + 3000;
  while (!session.exited && Date.now() < deadline) await sleep(50);
  session.exited ??= { code: null, signal: 'SIGKILL' };
  unregisterEngine(session.child.pid);
}

export async function engineCommand(session: EngineSession, command: string, width?: number, height?: number): Promise<string> {
  switch (command) {
    case 'toggle_physics_debug':
      return postToEngine(session, '@system/toggle_physics_debug');
    case 'toggle_profile':
      return postToEngine(session, '@system/toggle_profile');
    case 'resize':
      if (!width || !height) throw new Error('resize needs width and height');
      return postToEngine(session, '@render/resize', encodeResize(width, height));
    default:
      throw new Error(`Unknown engine command ${command}`);
  }
}

export async function sceneGraph(session: EngineSession): Promise<unknown> {
  if (!session.serviceUrl) throw new Error('The engine service URL is unknown.');
  const res = await fetch(`${session.serviceUrl}/scene_graph`, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`scene_graph failed: HTTP ${res.status}`);
  const text = await res.text();
  // The engine emits JSON with non-standard float formatting in rare cases (nan/inf); sanitize.
  return JSON.parse(text.replace(/\b-?(nan|inf)\b/gi, '0'));
}

// ---------------------------------------------------------------------------------------------
// Hot reload support for headless sessions.

const NOT_RELOADABLE = new Set(['/game.projectc', '/_BobBuildState_', '/digest_cache']);

export async function hashBuildOutputs(projectRoot: string, previous?: Map<string, FileStamp>): Promise<Map<string, FileStamp>> {
  const root = path.join(projectRoot, ...AGENT_BUILD_DIR.split('/'));
  const out = new Map<string, FileStamp>();
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[] = [];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        stack.push(p);
        continue;
      }
      const rel = '/' + path.relative(root, p).split(path.sep).join('/');
      const st = await fsp.stat(p);
      const prev = previous?.get(rel);
      if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs) {
        out.set(rel, prev);
        continue;
      }
      const hash = crypto.createHash('sha1').update(await fsp.readFile(p)).digest('hex');
      out.set(rel, { size: st.size, mtimeMs: st.mtimeMs, hash });
    }
  }
  return out;
}

export function changedResources(before: Map<string, FileStamp>, after: Map<string, FileStamp>): string[] {
  const changed: string[] = [];
  for (const [rel, stamp] of after) {
    if (NOT_RELOADABLE.has(rel) || !/c$/.test(rel) || rel.endsWith('.compcount_go')) continue;
    const prev = before.get(rel);
    if (prev && prev.hash !== stamp.hash) changed.push(rel);
  }
  return changed.sort();
}

export async function reloadResources(session: EngineSession, resources: string[]): Promise<void> {
  for (const batch of encodeReloadBatches(resources)) await postToEngine(session, '@resource/reload', batch);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
