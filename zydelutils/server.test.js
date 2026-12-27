'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { WebSocket } = require('ws');
const { createServer } = require('./server');

const KEY = 'a-long-admin-key-for-tests';

async function relay(t, options = {}) {
  const { server, relay: r } = createServer({ adminKey: KEY, ...options });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => {
    r.close();
    server.closeAllConnections();
    server.close();
  });
  const url = `ws://127.0.0.1:${server.address().port}/zydelutils`;
  return { url, rooms: r.rooms, player: (name, o) => player(url, name, o) };
}

/** Collects everything the relay says; `until` waits for a matching message. */
async function open(url, headers) {
  const ws = new WebSocket(url, { headers });
  const p = { ws, messages: [], frames: [], waiting: [], closed: null };
  ws.on('message', (data, binary) => {
    if (binary) p.frames.push({ kind: data[0], from: data.readInt32BE(1), seq: data.readInt32BE(5), payload: data.subarray(9) });
    else p.messages.push(JSON.parse(data));
    p.waiting = p.waiting.filter((check) => !check());
  });
  ws.on('close', (code) => {
    p.closed = code;
    p.waiting = p.waiting.filter((check) => !check());
  });
  p.say = (type, fields = {}) => ws.send(JSON.stringify({ type, ...fields }));
  p.when = (what, test) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out: ${what}; got ${JSON.stringify(p.messages.slice(-4))}`)), 2000);
    const check = () => {
      const found = test();
      if (found) {
        clearTimeout(timer);
        resolve(found);
      }
      return found;
    };
    if (!check()) p.waiting.push(check);
  });
  p.until = (type, match = () => true) => p.when(type, () => p.messages.findLast((m) => m.type === type && match(m)));
  p.last = (type) => p.messages.findLast((m) => m.type === type);
  p.media = (kind, seq, payload) => {
    const b = Buffer.alloc(9 + payload.length);
    b[0] = kind;
    b.writeInt32BE(999, 1); // a forged sender
    b.writeInt32BE(seq, 5);
    Buffer.from(payload).copy(b, 9);
    ws.send(b);
  };
  /** Resolves once the relay has handled everything sent so far. */
  p.sync = async () => {
    const pong = new Promise((done) => ws.once('pong', done));
    ws.ping();
    await pong;
  };
  await new Promise((done, fail) => {
    ws.once('open', done);
    ws.once('error', fail);
  });
  return p;
}

async function player(url, name, { voice = 'idle', share = false, wait = true, headers, ...join } = {}) {
  const p = await open(url, headers);
  p.say('hello', { protocol: 1, build: 1 });
  await p.until('welcome');
  p.say('join', { code: 'ELK7', password: '', name, uuid: '', identity: `id-${name}`, rejoin: true, ...join });
  if (!wait) return p;
  p.id = (await p.until('joined')).self;
  p.say('voice', { state: voice });
  p.say('share', { on: share });
  await p.sync();
  return p;
}

const admin = async (p, action, target, key = KEY) => {
  p.messages = p.messages.filter((m) => m.type !== 'admin_result');
  p.say('admin', { key, action, target });
  if (action !== 'watch') return p.until('admin_result');
};
const heardBy = (p, ...names) => p.until('hearing', (m) => m === p.last('hearing') && String(m.heardBy) === String(names));

test('passwords, codes and duplicate names', async (t) => {
  const r = await relay(t);
  const ann = await r.player('Ann', { create: true, rejoin: false, password: 'two words' });
  for (const [who, options, reason] of [
    ['Bob', { password: 'nope' }, /No party with that code and password/],
    ['Bob', { code: 'WXYZ', rejoin: false }, /No party with that code and password/],
    ['Bob', { create: true, password: 'two words' }, /already in use/],
    ['Bob', { code: 'A0B' }, /can't be used/],
    ['A_n§cn', { password: 'two words' }, /your name is already/],
    ['___', { password: 'two words' }, /name can't be used/],
  ]) {
    const p = await r.player(who, { wait: false, ...options });
    assert.match((await p.until('join_failed')).reason, reason);
  }
  const bob = await r.player('Bob', { password: 'two words' });
  assert.equal((await ann.until('member_joined')).member.name, 'Bob');
  assert.equal(bob.last('joined').members[0].name, 'Ann');
});

test('chat, position and pings reach the party only, from the real sender', async (t) => {
  const r = await relay(t);
  const ann = await r.player('Ann');
  const bob = await r.player('Bob');
  const eve = await r.player('Eve', { code: 'WXYZ' });
  ann.say('chat', { text: '§chi\u0007 there', from: 999 });
  ann.say('position', { x: 1, y: 2, z: 3, dimension: 'minecraft:overworld' });
  ann.say('position', { x: 'NaN', y: 2, z: 3 });
  ann.say('ping', { x: 4, y: 5, z: 6, dimension: 'minecraft:overworld', color: '#FFFFFF' });
  ann.say('ping', { x: 7, y: 5, z: 6, dimension: 'minecraft:overworld', color: '#FFFFFF' });
  await ann.sync();
  await bob.sync();
  assert.deepEqual(bob.last('chat'), { type: 'chat', from: ann.id, text: 'hi there' });
  assert.equal(bob.messages.filter((m) => m.type === 'position').length, 1);
  assert.equal(bob.last('ping').x, 4, 'the second ping is inside the cooldown');
  await eve.sync();
  assert.equal(eve.last('chat') ?? eve.last('position') ?? eve.last('ping'), undefined);
});

test('voice goes to everyone, or by the listener list', async (t) => {
  const r = await relay(t);
  const [ann, bob, cat] = [await r.player('Ann'), await r.player('Bob'), await r.player('Cat')];
  await heardBy(ann, 'Bob', 'Cat');
  const speak = async (p, seq) => {
    p.media(1, seq, [1, 2, 3]);
    await p.sync();
    await Promise.all([ann, bob, cat].map((x) => x.sync()));
    return [ann, bob, cat].map((x) => x.frames.filter((f) => f.seq === seq && f.from === p.id).length);
  };
  assert.deepEqual(await speak(ann, 1), [0, 1, 1]);
  await admin(ann, 'listen', 'Bob');
  await heardBy(cat, 'Bob');
  assert.deepEqual(await speak(ann, 2), [0, 1, 0]);
  assert.deepEqual(await speak(bob, 3), [1, 0, 1]);

  bob.ws.close();
  await heardBy(cat); // still restricted, so now nobody
  assert.equal(cat.last('hearing').restricted, true);
  assert.deepEqual(await (async () => { cat.media(1, 4, [1]); await cat.sync(); await ann.sync(); return ann.frames.filter((f) => f.seq === 4).length; })(), 0);

  const bob2 = await r.player('Bob');
  assert.equal(bob2.last('hearing').listener, true, 'the same player gets the role back');
  bob2.say('step_down');
  await cat.until('hearing', (m) => m === cat.last('hearing') && !m.restricted);
});

test("a listener's name can't be taken over", async (t) => {
  const r = await relay(t);
  const ann = await r.player('Ann');
  const bob = await r.player('Bob');
  await admin(ann, 'listen', 'Bob');
  bob.ws.close();
  await ann.until('member_left');
  const fake = await r.player('Bob', { identity: 'someone-else', wait: false });
  assert.match((await fake.until('join_failed')).reason, /belongs to one of the listeners/);
});

test('muted and disabled players are neither heard nor listed', async (t) => {
  const r = await relay(t);
  const ann = await r.player('Ann', { voice: 'muted' });
  const bob = await r.player('Bob');
  const cat = await r.player('Cat', { voice: 'disabled' });
  ann.media(1, 1, [1]);
  bob.media(1, 2, [1]);
  await Promise.all([ann.sync(), bob.sync()]);
  await Promise.all([ann, bob, cat].map((x) => x.sync()));
  assert.equal(bob.frames.length, 0);
  assert.equal(ann.frames.length, 1);
  assert.equal(cat.frames.length, 0);
  assert.deepEqual(ann.last('hearing').heardBy, []);
  assert.deepEqual(bob.last('hearing').heardBy, ['Ann']);
});

test('watching: listeners only, sharing on only, and the sharer always knows', async (t) => {
  const r = await relay(t);
  const ann = await r.player('Ann');
  const bob = await r.player('Bob', { share: true });
  const cat = await r.player('Cat');
  ann.say('watch', { target: bob.id });
  assert.match((await ann.until('watch_stopped')).reason, /listener list/);
  bob.media(2, 1, Buffer.alloc(60_000));
  await admin(ann, 'listen', 'Ann');
  ann.say('watch', { target: bob.id });
  assert.deepEqual((await bob.until('viewers')).viewers, [{ name: 'Ann', admin: false }]);
  bob.media(2, 2, Buffer.alloc(60_000));
  await ann.when('a frame', () => ann.frames.length > 0);
  await cat.sync();
  assert.deepEqual(ann.frames.map((f) => [f.seq, f.from, f.payload.length]), [[2, bob.id, 60_000]]);
  assert.equal(cat.frames.length, 0);

  await admin(ann, 'unlisten', 'Ann');
  await bob.until('viewers', (m) => m.viewers.length === 0);

  await admin(cat, 'watch', 'Bob');
  await bob.until('viewers', (m) => m.viewers[0]?.admin === true);
  bob.say('share', { on: false });
  assert.match((await cat.until('watch_stopped')).reason, /turned screen sharing off/);
  await admin(cat, 'watch', 'Bob');
  assert.match((await cat.until('watch_stopped', (m) => /isn't sharing/.test(m.reason))).reason, /isn't sharing/, 'even with the admin key');
});

test('admin commands need the key, and guessing is limited', async (t) => {
  const r = await relay(t);
  const ann = await r.player('Ann');
  for (let i = 0; i < 5; i++) assert.match((await admin(ann, 'listen', 'Ann', 'guess')).message, /didn't accept/);
  assert.match((await admin(ann, 'listen', 'Ann', KEY)).message, /Too many/);
  assert.equal(ann.last('hearing').restricted, false);

  const open = await relay(t, { adminKey: 'short' });
  const bob = await open.player('Bob');
  assert.match((await admin(bob, 'listen', 'Bob', 'short')).message, /no admin key/);
});

test('guessing party codes is limited per address', async (t) => {
  const r = await relay(t);
  await r.player('Ann', { password: 'pw' });
  const guess = async (headers) => {
    const p = await r.player('Eve', { wait: false, headers, password: 'x', rejoin: false });
    return (await p.until('join_failed')).reason;
  };
  const eve = { 'cf-connecting-ip': '203.0.113.5' };
  for (let i = 0; i < 10; i++) assert.match(await guess(eve), /No party/);
  assert.match(await guess(eve), /Too many tries/);
  assert.match(await guess({ 'cf-connecting-ip': '203.0.113.6' }), /No party/);
});

test('floods are cut down', async (t) => {
  const r = await relay(t);
  const ann = await r.player('Ann', { share: true });
  const bob = await r.player('Bob');
  await admin(bob, 'watch', 'Ann');
  await ann.until('viewers', (m) => m.viewers.length === 1);
  for (let i = 0; i < 400; i++) ann.media(1, i, [7]);
  for (let i = 0; i < 100; i++) ann.media(2, i, [7]);
  for (let i = 0; i < 300; i++) ann.say('chat', { text: 'x' });
  await ann.sync();
  await bob.sync();
  const count = (kind) => bob.frames.filter((f) => f.kind === kind).length;
  assert.ok(count(1) >= 90 && count(1) <= 130, `voice ${count(1)}`);
  assert.ok(count(2) >= 10 && count(2) <= 20, `video ${count(2)}`);
  assert.ok(bob.messages.filter((m) => m.type === 'chat').length <= 75);
});

test('outdated clients are told to update', async (t) => {
  const r = await relay(t, { minBuild: 3 });
  const old = await open(r.url);
  old.say('hello', { protocol: 1, build: 2 });
  assert.match((await old.until('outdated')).message, /update/);
  await old.when('close', () => old.closed === 4001);
});

test('a second connection from the same player replaces the first', async (t) => {
  const r = await relay(t);
  const first = await r.player('Ann');
  const second = await r.player('Ann');
  await first.until('replaced');
  await first.when('close', () => first.closed === 4000);
  assert.equal(second.last('joined').members.length, 0);
  second.ws.close();
  await new Promise((done) => setTimeout(done, 50));
  assert.equal(r.rooms.size, 0, 'empty parties are removed');
});

test('junk is ignored and strangers are turned away', async (t) => {
  const r = await relay(t);
  const ann = await r.player('Ann');
  for (const junk of ['', '{', 'null', '[]', '5', '{"type":"chat"}', '{"type":"watch","target":{}}', '{"type":"__proto__"}', '{"type":"admin"}']) ann.ws.send(junk);
  ann.ws.send(Buffer.from([1]));
  ann.ws.send(Buffer.alloc(9));
  await ann.sync();
  assert.equal(ann.ws.readyState, WebSocket.OPEN);
  await assert.rejects(open(r.url.replace('/zydelutils', '/')), /404/);
  await assert.rejects(open(r.url, { Origin: 'https://example.com' }), /403/);
  const huge = await r.player('Big');
  huge.ws.send(Buffer.alloc(200 * 1024));
  await huge.when('close', () => huge.closed === 1009);
});
