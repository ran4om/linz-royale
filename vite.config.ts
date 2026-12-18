import { defineConfig, type Plugin, type Connect } from 'vite';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { resolve } from 'node:path';

/**
 * Local WebRTC signaling fallback for LAN playtests (`npm run dev` / `npm run preview`).
 * Production on Vercel uses the public PeerJS broker instead — this middleware only
 * exists inside the Vite dev/preview server.
 *
 *   GET  /api/signal?room=ABCD&peer=<id>   -> text/event-stream. Events:
 *        `peers`   data: string[]                   (sent once on connect)
 *        `join`    data: { peer }                    (someone else joined)
 *        `leave`   data: { peer }
 *        `signal`  data: SignalEnvelope              (see src/shared/types.ts)
 *   GET  /api/signal?room=ABCD                     -> JSON { room, peers: string[] }
 *   POST /api/signal  body: SignalEnvelope          -> 204. Delivered to `to`, or to every
 *                                                     other peer in the room when `to` is omitted.
 */
function signalPlugin(): Plugin {
  const rooms = new Map<string, Map<string, ServerResponse>>();

  const send = (res: ServerResponse, event: string, data: unknown) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const roomOf = (code: string) => {
    let r = rooms.get(code);
    if (!r) rooms.set(code, (r = new Map()));
    return r;
  };
  const clean = (v: string | null) => (v ?? '').trim().slice(0, 64);

  const readBody = (req: IncomingMessage) =>
    new Promise<string>((resolve, reject) => {
      let raw = '';
      req.on('data', (c: Buffer) => {
        raw += c.toString('utf8');
        if (raw.length > 256_000) reject(new Error('payload too large'));
      });
      req.on('end', () => resolve(raw));
      req.on('error', reject);
    });

  const handler: Connect.NextHandleFunction = async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://local');
    const room = clean(url.searchParams.get('room')).toUpperCase();

    if (req.method === 'GET') {
      const peer = clean(url.searchParams.get('peer'));
      if (!room) {
        res.statusCode = 400;
        res.end('room required');
        return;
      }
      if (!peer) {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ room, peers: [...(rooms.get(room)?.keys() ?? [])] }));
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write('retry: 1500\n\n');
      const r = roomOf(room);
      r.get(peer)?.end();
      send(res, 'peers', [...r.keys()].filter((p) => p !== peer));
      for (const [id, other] of r) if (id !== peer) send(other, 'join', { peer });
      r.set(peer, res);
      const keepAlive = setInterval(() => res.write(': ka\n\n'), 15_000);
      req.on('close', () => {
        clearInterval(keepAlive);
        if (r.get(peer) === res) {
          r.delete(peer);
          for (const other of r.values()) send(other, 'leave', { peer });
          if (r.size === 0) rooms.delete(room);
        }
      });
      return;
    }

    if (req.method === 'POST') {
      try {
        const env = JSON.parse(await readBody(req)) as { room?: string; from?: string; to?: string };
        const code = clean(env.room ?? room).toUpperCase();
        const r = rooms.get(code);
        if (!r || !env.from) {
          res.statusCode = 404;
          res.end('unknown room or sender');
          return;
        }
        if (env.to) {
          const target = r.get(env.to);
          if (target) send(target, 'signal', env);
        } else {
          for (const [id, other] of r) if (id !== env.from) send(other, 'signal', env);
        }
        res.statusCode = 204;
        res.end();
      } catch (err) {
        res.statusCode = 400;
        res.end(String(err));
      }
      return;
    }

    res.statusCode = 405;
    res.end();
  };

  return {
    name: 'linz-royale-signal',
    configureServer(server) {
      server.middlewares.use('/api/signal', handler);
    },
    configurePreviewServer(server) {
      server.middlewares.use('/api/signal', handler);
    },
  };
}

export default defineConfig({
  plugins: [signalPlugin()],
  server: { host: true, port: 5173 },
  preview: { host: true, port: 4173 },
  build: {
    target: 'es2022',
    // Hashed bundles live in /_app so /assets/* stays free for map + model data (see vercel.json).
    assetsDir: '_app',
    chunkSizeWarningLimit: 2000,
    rollupOptions: {
      input: { main: resolve(__dirname, 'index.html'), drone: resolve(__dirname, 'drone.html') },
      output: {
        manualChunks(id) {
          if (id.includes('/node_modules/three/')) return 'three-vendor';
          if (id.includes('/node_modules/peerjs/') || id.includes('/node_modules/qrcode')) return 'net-vendor';
        },
      },
    },
  },
});
