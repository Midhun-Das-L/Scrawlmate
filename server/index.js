'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { attachWebSocketServer } = require('./ws');
const { GameManager } = require('./game');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
};

function createServer(options = {}) {
  const manager = new GameManager(options);

  const server = http.createServer((req, res) => {
    let urlPath;
    try {
      urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
    } catch {
      urlPath = null; // malformed escape such as "/%"
    }
    // fs throws synchronously on NUL bytes, so reject them here too
    if (urlPath === null || urlPath.includes('\0')) {
      res.writeHead(400);
      return res.end('Bad request');
    }

    if (urlPath === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, rooms: manager.rooms.size, players: manager.players.size }));
    }
    if (urlPath === '/api/rooms') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(manager.publicRooms()));
    }

    let filePath = path.normalize(path.join(PUBLIC_DIR, urlPath));
    if (!filePath.startsWith(PUBLIC_DIR)) {
      res.writeHead(403);
      return res.end('Forbidden');
    }
    fs.stat(filePath, (err, stat) => {
      if (!err && stat.isDirectory()) filePath = path.join(filePath, 'index.html');
      else if (err) filePath = path.join(PUBLIC_DIR, 'index.html'); // SPA fallback (e.g. /room/ABCDE)
      fs.readFile(filePath, (err2, data) => {
        if (err2) {
          res.writeHead(404);
          return res.end('Not found');
        }
        res.writeHead(200, {
          'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
          'Cache-Control': 'no-cache',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(data);
      });
    });
  });

  attachWebSocketServer(server, {
    path: '/ws',
    onConnection: (ws) => manager.connect(ws),
    allowedOrigins: (process.env.ALLOWED_ORIGINS || '').split(',').map((o) => o.trim()).filter(Boolean),
  });
  server.on('close', () => manager.stop());
  return { server, manager };
}

if (require.main === module) {
  const PORT = Number(process.env.PORT) || 3000;
  const { server } = createServer();
  server.listen(PORT, () => {
    console.log(`\n  🎨 Scrawlmate is running at http://localhost:${PORT}\n`);
  });
}

module.exports = { createServer };
