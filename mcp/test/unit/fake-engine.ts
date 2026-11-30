// A fake debug engine for tests: the HTTP engine service (/ping, /info, /post/...) plus the TCP log service.
import http from 'node:http';
import net from 'node:net';

export interface FakeEngine {
  port: number;
  logPort: number;
  /** Write a line to every connected log stream. */
  emit(line: string): void;
  close(): Promise<void>;
  /** URLs of the messages posted to the engine, in order. */
  posts: string[];
}

export interface FakeEngineOptions {
  /** First line the log service sends ("0 OK" accepts the connection). */
  handshake?: string;
  /** Called with each posted message (URL and protobuf body) before it is answered. */
  onPost?: (url: string, body: Buffer, engine: FakeEngine) => void;
}

export async function fakeEngine(options: FakeEngineOptions = {}): Promise<FakeEngine> {
  const clients = new Set<net.Socket>();
  const logServer = net.createServer((c) => {
    clients.add(c);
    c.write(options.handshake ?? '0 OK\n');
    c.on('close', () => clients.delete(c));
  });
  await new Promise<void>((r) => logServer.listen(0, '127.0.0.1', r));
  const logPort = (logServer.address() as net.AddressInfo).port;
  const posts: string[] = [];
  const service = http.createServer((req, res) => {
    if (req.url === '/ping') return res.end('PONG\n');
    if (req.url === '/info') return res.end(JSON.stringify({ version: '1.13.2', platform: 'arm64-android', sha1: 'x', log_port: String(logPort) }));
    if (req.url?.startsWith('/post/')) {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        posts.push(req.url!);
        options.onPost?.(req.url!, Buffer.concat(chunks), engine);
        res.end('');
        if (req.url === '/post/@system/exit') setTimeout(() => void engine.close(), 50);
      });
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((r) => service.listen(0, '127.0.0.1', r));
  let closed = false;
  const engine: FakeEngine = {
    port: (service.address() as net.AddressInfo).port,
    logPort,
    posts,
    emit: (line) => clients.forEach((c) => c.write(line + '\n')),
    close: async () => {
      if (closed) return;
      closed = true;
      clients.forEach((c) => c.destroy());
      service.closeAllConnections();
      await Promise.all([new Promise((r) => logServer.close(r)), new Promise((r) => service.close(r))]);
    },
  };
  return engine;
}
