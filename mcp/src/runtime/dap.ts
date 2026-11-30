// Debug Adapter Protocol client over TCP: Content-Length framed UTF-8 JSON, as spoken by the Lua debugger built into
// Defold debug and headless engines from 1.14.1 (engine/debugger in the Defold repository).
import net from 'node:net';

/** Larger than any message the engine sends (it caps them at 1 MiB); anything bigger means a broken stream. */
const MAX_MESSAGE = 16 * 1024 * 1024;
const MAX_HEADER = 4096;
export const DAP_REQUEST_TIMEOUT_MS = 10_000;

/** DAP bodies are loosely typed JSON; callers read the fields they need. */
export type DapBody = Record<string, unknown>;

export interface DapEvent {
  event: string;
  body: DapBody;
}

interface DapMessage {
  type?: unknown;
  seq?: unknown;
  request_seq?: unknown;
  command?: unknown;
  success?: unknown;
  message?: unknown;
  event?: unknown;
  body?: unknown;
}

/** A request the adapter answered with success=false, or that got no answer. */
export class DapError extends Error {
  constructor(
    message: string,
    readonly command: string,
  ) {
    super(message);
  }
}

interface Pending {
  command: string;
  resolve(body: unknown): void;
  reject(err: Error): void;
  timer: NodeJS.Timeout;
}

function duration(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${Math.round(ms / 1000)} s`;
}

export class DapClient {
  private buffer: Buffer = Buffer.alloc(0);
  private seq = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly eventListeners = new Set<(e: DapEvent) => void>();
  private readonly closeListeners = new Set<(reason: string) => void>();
  /** Why the connection ended; undefined while it is open. */
  closedReason?: string;

  private constructor(private readonly socket: net.Socket) {
    socket.on('data', (chunk: Buffer) => this.receive(chunk));
    socket.on('error', (err) => this.shutdown(`connection error: ${err.message}`));
    socket.on('close', () => this.shutdown('the debugger closed the connection'));
  }

  static connect(host: string, port: number, timeoutMs = 5000): Promise<DapClient> {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host, port });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`no Lua debugger answered at ${host}:${port} within ${duration(timeoutMs)}`));
      }, timeoutMs);
      socket.once('error', (err) => {
        clearTimeout(timer);
        reject(new Error(`cannot connect to the Lua debugger at ${host}:${port}: ${err.message}`));
      });
      socket.once('connect', () => {
        clearTimeout(timer);
        socket.removeAllListeners('error');
        socket.setNoDelay(true);
        resolve(new DapClient(socket));
      });
    });
  }

  get closed(): boolean {
    return this.closedReason !== undefined;
  }

  /** Send a request; resolves with the response body (an empty object when it has none). */
  request<T = Record<string, unknown>>(command: string, args?: object, timeoutMs = DAP_REQUEST_TIMEOUT_MS): Promise<T> {
    if (this.closedReason) return Promise.reject(new DapError(`Lua debugger disconnected (${this.closedReason})`, command));
    const seq = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(seq);
        reject(new DapError(`the Lua debugger did not answer ${command} within ${duration(timeoutMs)}`, command));
      }, timeoutMs);
      this.pending.set(seq, { command, resolve: resolve as (b: unknown) => void, reject, timer });
      this.write({ seq, type: 'request', command, arguments: args ?? {} });
    });
  }

  onEvent(listener: (e: DapEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onClose(listener: (reason: string) => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  /** Resolve on the next `name` event. Register before sending the request that triggers it. */
  waitForEvent(name: string, timeoutMs: number): Promise<DapEvent> {
    return new Promise((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        offEvent();
        offClose();
      };
      const timer = setTimeout(() => {
        done();
        reject(new DapError(`the Lua debugger sent no ${name} event within ${duration(timeoutMs)}`, name));
      }, timeoutMs);
      const offEvent = this.onEvent((e) => {
        if (e.event !== name) return;
        done();
        resolve(e);
      });
      const offClose = this.onClose((reason) => {
        done();
        reject(new DapError(`Lua debugger disconnected (${reason})`, name));
      });
    });
  }

  close(reason = 'closed by the client'): void {
    this.shutdown(reason);
    this.socket.destroy();
  }

  private write(message: object): void {
    const body = Buffer.from(JSON.stringify(message), 'utf8');
    this.socket.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body]));
  }

  private receive(chunk: Buffer): void {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    while (!this.closedReason) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n');
      if (headerEnd < 0) {
        if (this.buffer.length > MAX_HEADER) this.fail('invalid message header');
        return;
      }
      const header = this.buffer.subarray(0, headerEnd).toString('ascii');
      const m = /(?:^|\r\n)Content-Length:\s*(\d+)\s*(?:\r\n|$)/i.exec(header);
      const length = m ? Number(m[1]) : NaN;
      if (!(length > 0 && length <= MAX_MESSAGE)) return this.fail('invalid Content-Length');
      const start = headerEnd + 4;
      if (this.buffer.length < start + length) return;
      const text = this.buffer.subarray(start, start + length).toString('utf8');
      this.buffer = this.buffer.subarray(start + length);
      let message: unknown;
      try {
        message = JSON.parse(text);
      } catch {
        return this.fail('invalid JSON message');
      }
      if (typeof message !== 'object' || message === null) return this.fail('invalid message');
      this.dispatch(message as DapMessage);
    }
  }

  private dispatch(message: DapMessage): void {
    const body = (typeof message.body === 'object' && message.body !== null ? message.body : {}) as DapBody;
    if (message.type === 'response') {
      const pending = this.pending.get(Number(message.request_seq));
      if (!pending) return;
      this.pending.delete(Number(message.request_seq));
      clearTimeout(pending.timer);
      if (message.success === true) pending.resolve(body);
      else pending.reject(new DapError(String(message.message ?? `${pending.command} failed`), pending.command));
    } else if (message.type === 'event') {
      for (const listener of [...this.eventListeners]) listener({ event: String(message.event), body });
    } else if (message.type === 'request') {
      // Reverse requests (runInTerminal, startDebugging) do not apply to an engine we attach to.
      this.write({ seq: ++this.seq, type: 'response', request_seq: message.seq, command: message.command, success: false, message: 'not supported' });
    }
  }

  private fail(reason: string): void {
    this.close(`protocol error: ${reason}`);
  }

  private shutdown(reason: string): void {
    if (this.closedReason) return;
    this.closedReason = reason;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new DapError(`Lua debugger disconnected (${reason})`, p.command));
    }
    this.pending.clear();
    for (const listener of [...this.closeListeners]) listener(reason);
  }
}
