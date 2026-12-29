'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { createServer } = require('../server/index');
const { normalizeGuess, sanitizeSettings } = require('../server/game');

const GRACE = 600;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sockets = [];
let server, manager, port;

before(async () => {
  ({ server, manager } = createServer({ reconnectGraceMs: GRACE }));
  await new Promise((r) => server.listen(0, r));
  port = server.address().port;
});
after(() => {
  for (const ws of sockets) ws.close();
  server.close();
  server.closeAllConnections?.();
});

async function client(name) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  sockets.push(ws);
  const c = {
    ws,
    inbox: [],
    send: (type, data = {}) => ws.send(JSON.stringify({ type, ...data })),
    /** Remove and return the first message of this type, waiting for it if needed. */
    async next(type, pred = () => true) {
      for (const end = Date.now() + 3000; Date.now() < end; await sleep(5)) {
        const i = c.inbox.findIndex((m) => m.type === type && pred(m));
        if (i >= 0) return c.inbox.splice(i, 1)[0];
      }
      throw new Error(`Timed out waiting for ${type}`);
    },
  };
  ws.onmessage = (e) => c.inbox.push(JSON.parse(e.data));
  const welcome = await c.next('welcome');
  Object.assign(c, { id: welcome.id, token: welcome.token });
  c.send('hello', { name });
  return c;
}

async function lobby(settings = {}, names = ['Host', 'Guest']) {
  const host = await client(names[0]);
  host.send('createRoom', { name: 'Test', isPrivate: true, settings });
  const code = (await host.next('roomJoined')).room.id;
  const guests = [];
  for (const n of names.slice(1)) {
    const g = await client(n);
    g.send('joinRoom', { code });
    g.joined = await g.next('roomJoined');
    guests.push(g);
  }
  return { room: manager.rooms.get(code), host, guests, all: [host, ...guests] };
}

async function startDrawing(l) {
  l.host.send('startGame');
  await l.host.next('gameStarted');
  const drawer = l.all.find((c) => c.id === l.room.drawerId);
  const { choices } = await drawer.next('chooseWord');
  drawer.send('chooseWord', { index: 0 });
  await drawer.next('yourWord');
  return { drawer, guessers: l.all.filter((c) => c !== drawer), word: choices[0] };
}

const get = (path) =>
  new Promise((resolve, reject) => {
    http.get({ port, path }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
  });

test('malformed URLs get a 400 and do not crash the server', async () => {
  for (const path of ['/%', '/%E0%A4%A', '/%00']) assert.equal(await get(path), 400, path);
  assert.equal(await get('/healthz'), 200);
});

test('guesses work in non-Latin scripts', async () => {
  assert.equal(normalizeGuess('قِطَّة'), normalizeGuess('قطة'));
  assert.notEqual(normalizeGuess('कि'), normalizeGuess('का')); // vowel signs are significant
  assert.equal(normalizeGuess('Café!'), 'cafe');
  assert.deepEqual(sanitizeSettings({ customWords: ['!!!', '🍕🍕', 'പൂച്ച'] }).customWords, ['പൂച്ച']);

  const l = await lobby({ customWords: ['قطة', 'بيت', 'شمس'], customOnly: true });
  const { guessers: [g], word } = await startDrawing(l);
  g.send('chat', { text: '!!!' });
  await g.next('chat', (m) => m.text === '!!!');
  assert.equal(l.room.players.get(g.id).guessed, false);
  g.send('chat', { text: word });
  assert.equal((await g.next('guessed')).playerId, g.id);
});

test('custom words are only sent to the host, in the lobby', async () => {
  const customWords = ['rubber duck', 'moonwalk', 'pizza cat'];
  const l = await lobby({ customWords, customOnly: true }, ['Host', 'Guest', 'Third']);
  const [guest, third] = l.guests;
  assert.deepEqual(guest.joined.room.settings.customWords, []);
  assert.equal(guest.joined.room.settings.customWordCount, 3);

  l.host.send('updateSettings', { settings: { rounds: 2 } });
  assert.deepEqual((await l.host.next('settings')).settings.customWords, customWords);
  assert.deepEqual((await guest.next('settings')).settings.customWords, []);

  // a new host needs the list, otherwise their first settings change would erase it
  l.host.send('leaveRoom');
  assert.deepEqual((await guest.next('settings')).settings.customWords, customWords);
  await third.next('players', (m) => m.hostId === guest.id);
  assert.ok(!third.inbox.some((m) => m.type === 'settings' && m.settings.customWords.length));
});

test('a dropped player resumes with the same identity and score', async () => {
  const l = await lobby({}, ['A', 'B', 'C']);
  const { guessers: [g], word } = await startDrawing(l);
  g.send('chat', { text: word });
  await g.next('guessed');
  const { score } = l.room.players.get(g.id);
  assert.ok(score > 0);

  g.ws.close();
  await sleep(50);
  assert.equal(l.room.players.get(g.id).connected, false);

  const back = await client('B2');
  back.send('resume', { token: g.token });
  assert.equal((await back.next('resumed')).id, g.id);
  const snap = await back.next('roomJoined');
  assert.equal(snap.room.word, word);
  assert.equal(snap.room.players.find((p) => p.id === g.id).score, score);
  await sleep(GRACE + 400);
  assert.ok(l.room.players.has(g.id), 'seat is kept after the grace period once resumed');
});

test('a brief drop does not end a 2-player game, a long one does', async () => {
  const l = await lobby();
  const { guessers: [g] } = await startDrawing(l);
  g.ws.close();
  await sleep(100);
  assert.equal(l.room.state, 'drawing');
  await sleep(GRACE + 400);
  assert.equal(l.room.state, 'lobby');
  assert.equal(l.room.players.size, 1);
  assert.equal(manager.sessions.has(g.token), false);
});

test('a drawer who drops while choosing gets the choices back', async () => {
  const l = await lobby();
  l.host.send('startGame');
  await l.host.next('gameStarted');
  const drawer = l.all.find((c) => c.id === l.room.drawerId);
  const { choices } = await drawer.next('chooseWord');
  drawer.ws.close();
  await sleep(50);
  const back = await client('X');
  back.send('resume', { token: drawer.token });
  assert.deepEqual((await back.next('chooseWord')).choices, choices);
});

test('a live seat needs an explicit takeover, and bad tokens fail', async () => {
  const l = await lobby();
  const [g] = l.guests;
  const other = await client('Other');
  other.send('resume', { token: 'nope' });
  await other.next('resumeFailed');
  other.send('resume', { token: g.token }); // e.g. a duplicated tab
  await other.next('resumeFailed');
  other.send('resume', { token: g.token, takeover: true }); // half-open old socket
  assert.equal((await other.next('resumed')).id, g.id);
  await sleep(50);
  assert.equal(l.room.players.get(g.id).connected, true);
  assert.equal(l.room.players.size, 2);
});

test('draw messages are rate limited without affecting normal drawing', async () => {
  const l = await lobby();
  const { drawer } = await startDrawing(l);
  const op = { t: 'line', id: 's', c: '#000000', w: 5, pts: [[0, 0]] };
  for (let i = 0; i < 125; i++) drawer.send('draw', { op }); // 5s of drawing arriving at once
  await sleep(150);
  assert.equal(l.room.history.length, 125);
  for (let i = 0; i < 2000; i++) drawer.send('draw', { op });
  await sleep(300);
  assert.ok(l.room.history.length < 700, `kept ${l.room.history.length}`);
});
