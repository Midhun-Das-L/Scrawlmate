'use strict';
/**
 * Minimal, dependency-free WebSocket (RFC 6455) server implementation.
 * Supports text messages, fragmentation, ping/pong and close handshakes.
 * Protocol violations close the connection with the matching RFC status code.
 * Not implemented: extensions (e.g. compression), subprotocols and binary messages.
 */
const crypto = require('crypto');
const { EventEmitter } = require('events');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_PAYLOAD = 256 * 1024; // 256 KB per message
const MAX_BUFFERED = 8 * 1024 * 1024; // unsent bytes allowed before a slow client is dropped
const CLOSE_TIMEOUT_MS = 2000; // how long a client gets to finish the close handshake

const CLOSE = { PROTOCOL_ERROR: 1002, UNSUPPORTED: 1003, INVALID_TEXT: 1007, TOO_BIG: 1009 };

/** Decode strictly: returns null if the bytes are not valid UTF-8. */
function decodeUtf8(buf) {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf);
  } catch {
    return null;
  }
}

/** Status codes a peer may send (RFC 6455 section 7.4). 1005, 1006 and 1015 must never be on the wire. */
function isValidCloseCode(code) {
  return (code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code)) || (code >= 3000 && code <= 4999);
}

class WebSocketConnection extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentSize = 0;
    this.fragmentOp = 0; // opcode of the message being reassembled, 0 if none
    this.isOpen = true;
    this.isAlive = true;

    socket.setNoDelay(true);
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._handleClose());
    socket.on('error', () => this._handleClose());
  }

  _onData(chunk) {
    if (!this.isOpen) return; // closing: ignore anything that still arrives
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    while (this.isOpen) {
      if (this.buffer.length < 2) return;
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let length = b1 & 0x7f;
      let offset = 2;

      if (b0 & 0x70) return this.close(CLOSE.PROTOCOL_ERROR); // reserved bits need an extension
      if (!masked) return this.close(CLOSE.PROTOCOL_ERROR); // clients MUST mask frames
      // control frames can't be fragmented or longer than 125 bytes
      if (opcode >= 0x8 && (!fin || length > 125)) return this.close(CLOSE.PROTOCOL_ERROR);

      if (length === 126) {
        if (this.buffer.length < 4) return;
        length = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this.buffer.length < 10) return;
        const big = this.buffer.readBigUInt64BE(2);
        if (big > BigInt(MAX_PAYLOAD)) return this.close(CLOSE.TOO_BIG);
        length = Number(big);
        offset = 10;
      }
      if (length > MAX_PAYLOAD) return this.close(CLOSE.TOO_BIG);

      const maskOffset = offset;
      offset += 4;
      if (this.buffer.length < offset + length) return;

      const payload = Buffer.from(this.buffer.subarray(offset, offset + length));
      const mask = this.buffer.subarray(maskOffset, maskOffset + 4);
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      this.buffer = this.buffer.subarray(offset + length);
      this._onFrame(fin, opcode, payload);
    }
  }

  _onFrame(fin, opcode, payload) {
    switch (opcode) {
      case 0x8: // close
        return this._onCloseFrame(payload);
      case 0x9: // ping
        this._writeFrame(0xa, payload);
        return;
      case 0xa: // pong
        this.isAlive = true;
        return;
      case 0x1: // text
        if (this.fragmentOp) return this.close(CLOSE.PROTOCOL_ERROR); // previous message isn't finished
        this.fragmentOp = opcode;
        break;
      case 0x2: // binary
        return this.close(CLOSE.UNSUPPORTED);
      case 0x0: // continuation
        if (!this.fragmentOp) return this.close(CLOSE.PROTOCOL_ERROR); // nothing to continue
        break;
      default:
        return this.close(CLOSE.PROTOCOL_ERROR);
    }
    this.fragmentSize += payload.length;
    if (this.fragmentSize > MAX_PAYLOAD) return this.close(CLOSE.TOO_BIG);
    if (payload.length) this.fragments.push(payload); // empty fragments are legal but not worth storing
    if (!fin) return;

    const text = decodeUtf8(Buffer.concat(this.fragments));
    this.fragments = [];
    this.fragmentSize = 0;
    this.fragmentOp = 0;
    if (text === null) return this.close(CLOSE.INVALID_TEXT);
    this.isAlive = true;
    this.emit('message', text);
  }

  _onCloseFrame(payload) {
    if (payload.length === 0) return this.close(null);
    if (payload.length === 1) return this.close(CLOSE.PROTOCOL_ERROR);
    const code = payload.readUInt16BE(0);
    if (!isValidCloseCode(code)) return this.close(CLOSE.PROTOCOL_ERROR);
    if (decodeUtf8(payload.subarray(2)) === null) return this.close(CLOSE.INVALID_TEXT);
    this.close(code); // echo the peer's code
  }

  _writeFrame(opcode, payload) {
    if (!this.isOpen || this.socket.destroyed) return;
    if (this.socket.writableLength > MAX_BUFFERED) {
      // The client isn't reading. Destroy only: 'close' then fires later, not in the middle of a broadcast.
      this.socket.destroy();
      return;
    }
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, len]);
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    this.socket.write(Buffer.concat([header, payload]));
  }

  send(data) {
    this._writeFrame(0x1, Buffer.from(typeof data === 'string' ? data : JSON.stringify(data), 'utf8'));
  }

  ping() {
    this._writeFrame(0x9, Buffer.alloc(0));
  }

  /** Send a close frame and end the connection. `null` sends no status code. */
  close(code = 1000) {
    if (!this.isOpen) return;
    const buf = Buffer.alloc(code === null ? 0 : 2);
    if (code !== null) buf.writeUInt16BE(code, 0);
    this._writeFrame(0x8, buf);
    this.socket.end();
    this.socket.resume(); // keep draining so the peer's side can finish
    const timer = setTimeout(() => this.socket.destroy(), CLOSE_TIMEOUT_MS);
    timer.unref();
    this.socket.once('close', () => clearTimeout(timer));
    this._handleClose();
  }

  terminate() {
    this.socket.destroy();
    this._handleClose();
  }

  _handleClose() {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.emit('close');
  }
}

/**
 * Browsers always send Origin, so this stops other websites from opening sockets through their visitors.
 * Requests without one (bots, tests, CLI tools) are allowed.
 */
function isAllowedOrigin(req, allowedOrigins) {
  const { origin, host } = req.headers;
  if (origin === undefined || allowedOrigins.includes(origin)) return true;
  try {
    return new URL(origin).host === String(host).toLowerCase();
  } catch {
    return false; // includes the opaque origin "null"
  }
}

/** Returns null if the handshake is acceptable, otherwise the HTTP response head to reject it with. */
function rejectHandshake(req, path, allowedOrigins) {
  const h = req.headers;
  const connection = String(h.connection || '').toLowerCase().split(',').map((t) => t.trim());
  const valid =
    req.method === 'GET' &&
    (req.url || '').split('?')[0] === path &&
    (h.upgrade || '').toLowerCase() === 'websocket' &&
    connection.includes('upgrade') &&
    /^[A-Za-z0-9+/]{22}==$/.test(h['sec-websocket-key'] || ''); // 16 bytes in base64
  if (!valid) return '400 Bad Request';
  if (h['sec-websocket-version'] !== '13') return '426 Upgrade Required\r\nSec-WebSocket-Version: 13';
  if (!isAllowedOrigin(req, allowedOrigins)) return '403 Forbidden';
  return null;
}

/**
 * Attach a WebSocket endpoint to an existing http.Server.
 * @param {import('http').Server} server
 * @param {{ path?: string, onConnection: (ws: WebSocketConnection, req) => void, heartbeatMs?: number, allowedOrigins?: string[] }} opts
 *   allowedOrigins: extra origins to accept besides the server's own host
 */
function attachWebSocketServer(server, { path = '/ws', onConnection, heartbeatMs = 25000, allowedOrigins = [] }) {
  const clients = new Set();

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy()); // http no longer handles errors for this socket
    const rejection = rejectHandshake(req, path, allowedOrigins);
    if (rejection) {
      socket.end(`HTTP/1.1 ${rejection}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
      return;
    }
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    const ws = new WebSocketConnection(socket);
    clients.add(ws);
    ws.on('close', () => clients.delete(ws));
    onConnection(ws, req);
    if (head.length) ws._onData(head); // frames sent along with the handshake
  });

  const heartbeat = setInterval(() => {
    for (const ws of clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, heartbeatMs);
  heartbeat.unref();
  server.on('close', () => clearInterval(heartbeat));

  return { clients };
}

module.exports = { attachWebSocketServer, WebSocketConnection };
