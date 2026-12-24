import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { connect } from 'node:net';
import { execFileSync } from 'node:child_process';

let A = 'http://127.0.0.1:' + (process.env.PORT_A || 8081);
const B = 'http://127.0.0.1:' + (process.env.PORT_B || 8082);
const newRoom = () => randomUUID().replaceAll('-', '');
const path = room => '/rooms/' + room + '/messages';

async function request(url, status = 200, options = {}) {
  const res = await fetch(url, { signal: AbortSignal.timeout(7000), ...options });
  const value = await res.json();
  assert.equal(res.status, status, url + ' ' + JSON.stringify(value));
  return value;
}

const post = (base, room, body, user = 'ada', status = 201, type = 'text/plain') =>
  request(base + path(room), status, {
    method: 'POST', body, headers: { 'Content-Type': type, 'X-User': user }
  });
const history = (base, room, query = '') => request(base + path(room) + query);

async function eventually(check, message) {
  const end = Date.now() + 12000;
  while (Date.now() < end) {
    if (await check()) return;
    await delay(15);
  }
  assert.fail(message);
}

async function ready(base) {
  await eventually(async () => {
    try { return (await request(base + '/health')).status === 'ok'; }
    catch { return false; }
  }, 'Node did not become healthy at ' + base);
}

async function subscribe(t, base, room, user, after) {
  const url = base.replace('http:', 'ws:') + '/rooms/' + room + '/ws?user=' + user;
  const ws = new WebSocket(url + (after ? '&after=' + after : ''));
  const events = [];
  ws.onmessage = e => events.push(JSON.parse(e.data));
  t.after(() => ws.close());
  await once(ws, 'open', { signal: AbortSignal.timeout(6000) });
  return {
    ws, events,
    async read(n = 1) {
      await eventually(() => events.length >= n, 'Missing event on ' + url);
      return events.splice(0, n);
    }
  };
}

test('both nodes are ready and expose only the API', async () => {
  await Promise.all([ready(A), ready(B)]);
  await request(A + '/', 404);
  await request(B + '/rooms/test/messages', 405, { method: 'DELETE' });
});

test('REST preserves Unicode, control characters, author and message ID across nodes', async () => {
  const room = newRoom();
  const text = '☄️ "hello" \\\n\r\t\0\r\n*3\r\n$4\r\nPING';
  assert.deepEqual(await history(A, room), []);
  const m = await post(A, room, text, 'grace');
  assert.match(m.id, /^\d+-\d+$/);
  assert.deepEqual(m, { id: m.id, room, text, user: 'grace' });
  assert.deepEqual(await history(B, room), [m]);
});

test('latest page and exclusive cursor pages are chronological', async () => {
  const room = newRoom();
  const all = [];
  for (const body of ['a', 'b', 'c', 'd']) all.push(await post(B, room, body));
  assert.deepEqual(await history(A, room, '?limit=2'), all.slice(-2));
  assert.deepEqual(await history(A, room, '?after=' + all[0].id + '&limit=2'), all.slice(1,3));
  assert.deepEqual(await history(B, room, '?after=' + all[3].id), []);
});

test('two-way WebSocket fan-out, REST publication and isolation', async t => {
  const room = newRoom();
  const other = newRoom();
  await post(A, room, 'earlier');
  const a = await subscribe(t, A, room, 'a');
  const b = await subscribe(t, B, room, 'b');
  const c = await subscribe(t, A, other, 'c');
  const one = await post(B, room, 'one');
  assert.deepEqual(await a.read(), [one]);
  assert.deepEqual(await b.read(), [one]);
  a.ws.send('two');
  const [two] = await b.read();
  assert.deepEqual(two, { id: two.id, room, text: 'two', user: 'a' });
  b.ws.send('é'.repeat(2048));
  const [three] = await b.read();
  assert.equal(three.user, 'b');
  assert.equal(three.text, 'é'.repeat(2048));
  assert.deepEqual(await a.read(2), [two, three]);
  const privateRoom = await post(B, other, 'only here');
  assert.deepEqual(await c.read(), [privateRoom]);
  assert.deepEqual(await history(B, other), [privateRoom]);
  assert.deepEqual((await history(A, room)).slice(1), [one, two, three]);
});

test('resume on a different node replays missed messages then switches to live', async t => {
  const room = newRoom();
  const a = await subscribe(t, A, room, 'a');
  a.ws.send('start');
  const [last] = await a.read();
  a.ws.close(1000);
  await once(a.ws, 'close', { signal: AbortSignal.timeout(4000) });
  const missed = await post(A, room, 'offline');
  const b = await subscribe(t, B, room, 'a', last.id);
  const live = await post(A, room, 'live');
  assert.deepEqual(await b.read(2), [missed, live]);
});

test('concurrent publications have one order on both nodes, including multi-batch replay', async t => {
  const room = newRoom();
  const a = await subscribe(t, A, room, 'watcher');
  const b = await subscribe(t, B, room, 'observer');
  const published = [];
  for (let i = 0; i < 5; i++) {
    published.push(...await Promise.all(Array.from({ length: 16 }, (_, j) =>
      post(j % 2 ? A : B, room, String(i * 16 + j)))));
  }
  const log = await history(B, room, '?limit=100');
  assert.equal(log.length, 80);
  assert.equal(new Set(log.map(m => m.id)).size, 80);
  assert.deepEqual(new Set(log.map(m => m.text)), new Set(published.map(m => m.text)));
  assert.deepEqual(await a.read(80), log);
  assert.deepEqual(await b.read(80), log);
  const replay = await subscribe(t, B, room, 'late', '0-0');
  assert.deepEqual(await replay.read(80), log);
});

test('invalid REST and upgrade requests do not write', async () => {
  const room = newRoom();
  for (const query of ['?limit=0','?limit=101','?after=$','?after=3','?limit=2&limit=3','?x=1'])
    await request(A + path(room) + query, 400);
  await post(A, room, ' ', 'abc', 400);
  await post(A, room, 'bad', 'bad/name', 400);
  await post(A, 'bad:room', 'bad', 'a', 400);
  await post(A, room, 'bad', 'a', 415, 'application/json');
  await post(B, room, Buffer.from([0xff]), 'a', 400);
  await post(B, room, 'a'.repeat(4097), 'a', 413);
  await request(A + '/rooms/' + room + '/ws?user=abc', 400);
  assert.deepEqual(await history(B, room), []);
});

test('binary, empty and oversize WebSocket messages close with the appropriate code', async t => {
  const room = newRoom();
  for (const [body, code] of [[new Uint8Array([1]), 1003], ['  ', 1008], ['a'.repeat(4097), 1009]]) {
    const { ws } = await subscribe(t, A, room, 'client');
    const closed = once(ws, 'close', { signal: AbortSignal.timeout(4000) });
    ws.send(body);
    assert.equal((await closed)[0].code, code);
  }
  assert.deepEqual(await history(B, room), []);
});

// Use a raw client for frames a conforming WebSocket library won't expose.
async function wire(t, room) {
  const s = connect(Number(new URL(A).port), '127.0.0.1');
  t.after(() => s.destroy());
  let received = Buffer.alloc(0);
  s.on('data', chunk => { received = Buffer.concat([received, chunk]); });
  await once(s, 'connect');
  s.write(['GET /rooms/' + room + '/ws?user=wire HTTP/1.1', 'Host: localhost',
    'Connection: keep-alive, Upgrade', 'Upgrade: websocket', 'Sec-WebSocket-Version: 13',
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', '', ''].join('\r\n'));
  await eventually(() => received.includes('\r\n\r\n'), 'Missing handshake');
  assert.match(received.toString(), /^HTTP\/1.1 101 /);
  assert.ok(received.includes('s3pPLMBiTxaQ9kYGzzhZRbK+xOo='));
  received = received.subarray(received.indexOf('\r\n\r\n') + 4);
  return {
    send(bits, bytes) {
      const mask = [1,2,3,4];
      s.write(Buffer.from([bits, 128 | bytes.length, ...mask, ...bytes.map((b,i) => b ^ mask[i%4])]));
    },
    socket: s,
    async take(n) {
      await eventually(() => received.length >= n, 'Expected frame from server');
      const bytes = received.subarray(0,n);
      received = received.subarray(n);
      return [...bytes];
    }
  };
}

test('fragmented UTF-8 text with an interleaved ping is one message', async t => {
  const room = newRoom();
  const listener = await subscribe(t, B, room, 'b');
  const client = await wire(t, room);
  client.send(0x01, [0xe2]);
  client.send(0x89, [42]);
  assert.deepEqual(await client.take(3), [0x8a, 1, 42]);
  client.send(0x80, [0x98, 0x83]);
  const [m] = await listener.read();
  assert.equal(m.text, '☃');
  assert.deepEqual(await history(B, room), [m]);
});

test('unmasked frames and invalid UTF-8 are rejected', async t => {
  const room = newRoom();
  const a = await wire(t, room);
  a.socket.write(Buffer.from([0x81, 1, 65]));
  assert.deepEqual(await a.take(4), [0x88, 2, 3, 234]);
  const b = await wire(t, room);
  b.send(0x81, [0xff]);
  assert.deepEqual(await b.take(4), [0x88, 2, 3, 239]);
  assert.deepEqual(await history(B, room), []);
});

// Only the throwaway Compose project created by test.sh runs outage tests.
const project = process.env.CHAT_TEST_PROJECT;
if (/^rattle-test-[0-9]+$/.test(project || '')) {
  const compose = (...args) => execFileSync('docker', ['compose', '-p', project, ...args], { stdio: 'pipe' });
  test('only the latest 1000 messages are retained in a room', async () => {
    const room = newRoom();
    await post(A, room, 'evicted');
    const oldest = await post(B, room, 'oldest retained');
    for (let i = 0; i < 999; i += 16) {
      await Promise.all(Array.from({ length: Math.min(16, 999 - i) }, (_, n) =>
        post(A, room, String(i + n))));
    }
    assert.deepEqual(await history(B, room, '?after=0-0&limit=1'), [oldest]);
  });
  test('the remaining node accepts messages and the restarted node catches up', async () => {
    const room = newRoom();
    const first = await post(A, room, 'before');
    compose('stop', 'chat-a');
    const second = await post(B, room, 'during');
    compose('start', 'chat-a');
    // Docker can reassign an ephemeral host port on container restart.
    A = 'http://' + compose('port', 'chat-a', '8080').toString().trim();
    await ready(A);
    assert.deepEqual(await history(A, room), [first, second]);
  });
  test('Redis outage fails closed and persisted history survives restart', async t => {
    const room = newRoom();
    const first = await post(B, room, 'saved');
    const { ws } = await subscribe(t, A, room, 'sam');
    const closed = once(ws, 'close', { signal: AbortSignal.timeout(8000) });
    compose('stop', 'redis');
    assert.equal((await closed)[0].code, 1011);
    await request(A + '/health', 503);
    await post(B, room, 'rejected', 'user', 503);
    compose('start', 'redis');
    await ready(A);
    assert.deepEqual(await history(A, room), [first]);
    const second = await post(A, room, 'after recovery');
    const resumed = await subscribe(t, B, room, 'sam', first.id);
    assert.deepEqual(await resumed.read(), [second]);
  });
}
