'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const net = require('net');
const { attachWebSocketServer } = require('../server/ws');

let server, port, clients;
let lastServerSide;

before(async () => {
  server = http.createServer();
  ({ clients } = attachWebSocketServer(server, {
    allowedOrigins: ['https://play.example.com'],
    onConnection: (ws) => {
      lastServerSide = ws;
      ws.on('message', (m) => ws.send(`echo:${m}`));
    },
  }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
});
after(() => server.close());

const TEXT = 1, BINARY = 2, CONT = 0, CLOSE = 8, PING = 9, PONG = 10;

/** Build a client frame. Every part of the header can be made invalid on purpose. */
function frame(opcode, payload = '', { fin = true, rsv = 0, mask = true } = {}) {
  const data = Buffer.from(payload);
  const key = Buffer.from([1, 2, 3, 4]);
  const head = Buffer.alloc(data.length < 126 ? 2 : data.length < 65536 ? 4 : 10);
  head[0] = (fin ? 0x80 : 0) | (rsv << 4) | opcode;
  if (data.length < 126) head[1] = data.length;
  else if (data.length < 65536) { head[1] = 126; head.writeUInt16BE(data.length, 2); }
  else { head[1] = 127; head.writeBigUInt64BE(BigInt(data.length), 2); }
  if (!mask) return Buffer.concat([head, data]);
  head[1] |= 0x80;
  return Buffer.concat([head, key, data.map((b, i) => b ^ key[i & 3])]);
}

/** Parse the (short, unmasked) frames the server sends back. */
function parse(buf) {
  const out = [];
  while (buf.length >= 2) {
    const long = buf[1] === 126;
    const len = long ? buf.readUInt16BE(2) : buf[1];
    const at = long ? 4 : 2;
    out.push({ opcode: buf[0] & 0x0f, payload: buf.subarray(at, at + len) });
    buf = buf.subarray(at + len);
  }
  return out;
}

const HEADERS = {
  Host: 'localhost',
  Upgrade: 'websocket',
  Connection: 'keep-alive, Upgrade',
  'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
  'Sec-WebSocket-Version': '13',
};

/** Handshake, send bytes, and collect everything until the server closes (or `wait` ms pass). */
function exchange(chunks = [], { headers = {}, wait = 300, withHandshake = false } = {}) {
  return new Promise((resolve, reject) => {
    const all = { ...HEADERS, ...headers };
    const lines = Object.entries(all).filter(([, v]) => v !== null).map(([k, v]) => `${k}: ${v}`);
    const request = Buffer.from(`GET /ws HTTP/1.1\r\n${lines.join('\r\n')}\r\n\r\n`);
    const s = net.connect(port, '127.0.0.1');
    let got = Buffer.alloc(0);
    let sent = withHandshake;
    const finish = (closed) => {
      clearTimeout(timer);
      s.destroy();
      const split = got.indexOf('\r\n\r\n');
      const frames = parse(got.subarray(split + 4));
      const close = frames.find((f) => f.opcode === CLOSE);
      resolve({
        status: Number(got.toString('latin1', 9, 12)),
        head: got.toString('latin1', 0, split),
        frames,
        closed,
        code: close && close.payload.length ? close.payload.readUInt16BE(0) : null,
      });
    };
    const timer = setTimeout(() => finish(false), wait);
    s.on('error', reject);
    s.on('end', () => finish(true));
    s.on('data', (d) => {
      got = Buffer.concat([got, d]);
      if (!sent && got.includes('\r\n\r\n')) {
        sent = true;
        for (const c of chunks) s.write(c);
      }
    });
    s.write(withHandshake ? Buffer.concat([request, ...chunks]) : request);
  });
}

const texts = (r) => r.frames.filter((f) => f.opcode === TEXT).map((f) => f.payload.toString());

test('handshake validation', async () => {
  const status = async (headers) => (await exchange([], { headers, wait: 100 })).status;
  assert.equal(await status({}), 101);
  assert.equal(await status({ 'Sec-WebSocket-Key': null }), 400);
  assert.equal(await status({ 'Sec-WebSocket-Key': 'short' }), 400);
  const old = await exchange([], { headers: { 'Sec-WebSocket-Version': '8' }, wait: 100 });
  assert.equal(old.status, 426);
  assert.match(old.head, /Sec-WebSocket-Version: 13/);
});

test('origin policy', async () => {
  const status = async (Origin) => (await exchange([], { headers: { Origin }, wait: 100 })).status;
  assert.equal(await status('http://localhost'), 101);
  assert.equal(await status('https://play.example.com'), 101);
  assert.equal(await status('https://evil.example'), 403);
  assert.equal(await status('null'), 403);
});

test('valid messages, fragments and control frames', async () => {
  const r = await exchange([
    frame(TEXT, 'hi'),
    frame(TEXT, 'caf', { fin: false }),
    frame(PING, 'p'), // control frames may arrive between fragments
    frame(CONT, '', { fin: false }),
    frame(CONT, Buffer.from('é').subarray(0, 1), { fin: false }), // a character split across frames
    frame(CONT, Buffer.from('é').subarray(1)),
    frame(TEXT, ''),
  ]);
  assert.deepEqual(texts(r), ['echo:hi', 'echo:café', 'echo:']);
  assert.equal(r.frames.find((f) => f.opcode === PONG).payload.toString(), 'p');
  assert.equal(r.closed, false);
});

test('frames sent together with the handshake, or one byte at a time, are handled', async () => {
  assert.deepEqual(texts(await exchange([frame(TEXT, 'early')], { withHandshake: true })), ['echo:early']);
  const bytes = [...frame(TEXT, 'x'.repeat(200))].map((b) => Buffer.from([b]));
  assert.deepEqual(texts(await exchange(bytes)), [`echo:${'x'.repeat(200)}`]);
});

const big = Buffer.alloc(200 * 1024, 'a');
const closeWith = (code, reason = '') => {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(code);
  return Buffer.concat([b, Buffer.from(reason)]);
};
const violations = [
  ['reserved bit set', 1002, [frame(TEXT, 'x', { rsv: 4 })]],
  ['unknown opcode', 1002, [frame(3, 'x')]],
  ['unmasked frame', 1002, [frame(TEXT, 'x', { mask: false })]],
  ['continuation with nothing to continue', 1002, [frame(CONT, 'x')]],
  ['new message inside a fragmented one', 1002, [frame(TEXT, 'a', { fin: false }), frame(TEXT, 'b')]],
  ['fragmented ping', 1002, [frame(PING, 'x', { fin: false })]],
  ['ping over 125 bytes', 1002, [frame(PING, 'x'.repeat(126))]],
  ['binary message', 1003, [frame(BINARY, 'x')]],
  ['invalid UTF-8', 1007, [frame(TEXT, Buffer.from([0xc3, 0x28]))]],
  ['message too big', 1009, [frame(TEXT, Buffer.alloc(300 * 1024, 'a'))]],
  ['fragments too big together', 1009, [frame(TEXT, big, { fin: false }), frame(CONT, big)]],
  ['one-byte close payload', 1002, [frame(CLOSE, 'x')]],
  ['reserved close code', 1002, [frame(CLOSE, closeWith(1005))]],
  ['close reason with invalid UTF-8', 1007, [frame(CLOSE, closeWith(1000, Buffer.from([0xff])))]],
];
for (const [name, code, chunks] of violations) {
  test(`${name} closes with ${code}`, async () => {
    const r = await exchange([...chunks, frame(TEXT, 'after')], { wait: 1000 });
    assert.equal(r.code, code);
    assert.equal(r.closed, true);
    assert.deepEqual(texts(r), [], 'nothing is processed after the violation');
  });
}

test('close handshake echoes the code', async () => {
  assert.equal((await exchange([frame(CLOSE, closeWith(1000, 'bye'))])).code, 1000);
  const empty = await exchange([frame(CLOSE)]);
  assert.equal(empty.closed, true);
  assert.equal(empty.code, null);
});

test('a client that stops reading is dropped instead of buffering forever', async () => {
  const s = net.connect(port, '127.0.0.1');
  s.on('error', () => {});
  s.write(`GET /ws HTTP/1.1\r\n${Object.entries(HEADERS).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`);
  await new Promise((r) => s.once('data', r));
  s.pause();
  const ws = lastServerSide;
  const msg = 'x'.repeat(1024 * 1024);
  let duringSend = false;
  let sending = true;
  const closed = new Promise((r) => ws.on('close', () => { duringSend = sending; r(); }));
  for (let i = 0; i < 40; i++) ws.send(msg);
  sending = false;
  await closed;
  assert.equal(duringSend, false, 'close must not fire in the middle of a broadcast');
  assert.equal(clients.has(ws), false);
  s.destroy();
});
