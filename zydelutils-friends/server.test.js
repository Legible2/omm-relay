const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { WebSocket } = require('ws');
const { startRelay, hashPassword } = require('./server.js');

const ALICE = '00000000-0000-0000-0000-00000000000a';
const BOB = '00000000-0000-0000-0000-00000000000b';
const PASSWORD = 'pässword 1';

async function relay(t, options = {}) {
	const running = startRelay({ passwordHash: hashPassword(PASSWORD), port: 0, ...options });
	await once(running.server, 'listening');
	t.after(() => running.stop());
	return `ws://localhost:${running.server.address().port}`;
}

function dial(url, password, options = {}) {
	const headers = password === undefined ? {} : { Authorization: 'Bearer ' + Buffer.from(password).toString('base64') };
	return new WebSocket(url, { headers, ...options });
}

// A friend that keeps everything it receives; next() returns the messages in order.
async function join(url, uuid, name, options) {
	const socket = dial(url, PASSWORD, options);
	const inbox = [];
	const waiting = [];
	socket.on('message', (data) => {
		const message = JSON.parse(data);
		if (waiting.length) waiting.shift()(message);
		else inbox.push(message);
	});
	await once(socket, 'open');
	const friend = {
		socket,
		inbox,
		send: (message) => socket.send(typeof message === 'string' ? message : JSON.stringify(message)),
		next: () => inbox.length ? Promise.resolve(inbox.shift()) : new Promise((resolve) => waiting.push(resolve)),
	};
	if (uuid) friend.send({ type: 'hello', uuid, name });
	return friend;
}

async function aliceAndBob(t, options) {
	const url = await relay(t, options);
	const alice = await join(url, ALICE, 'Alice');
	assert.deepEqual(await alice.next(), { type: 'friends', uuids: [], names: [] });
	const bob = await join(url, BOB, 'Bob');
	assert.deepEqual(await alice.next(), { type: 'friends', uuids: [BOB], names: ['Bob'] });
	assert.deepEqual(await bob.next(), { type: 'friends', uuids: [ALICE], names: ['Alice'] });
	return { url, alice, bob };
}

for (const [label, password] of [['a wrong', 'nope'], ['an empty', ''], ['no', undefined]]) {
	test(`refuses ${label} password`, async (t) => {
		const socket = dial(await relay(t), password);
		const [error] = await once(socket, 'error');
		assert.match(error.message, /401/);
	});
}

test('refuses the password hash itself, since that one is public', async (t) => {
	const socket = dial(await relay(t), hashPassword(PASSWORD));
	const [error] = await once(socket, 'error');
	assert.match(error.message, /401/);
});

test('will not start without a password', () => {
	assert.throws(() => hashPassword(''), /password/);
	assert.throws(() => startRelay({ passwordHash: '', port: 0 }), /password/);
});

test('chat reaches everyone, and only the sender gets the id back', async (t) => {
	const { alice, bob } = await aliceAndBob(t);
	alice.send({ type: 'chat', id: 7, text: 'hi "there" ✔' });
	assert.deepEqual(await alice.next(), { type: 'chat', name: 'Alice', text: 'hi "there" ✔', id: 7 });
	assert.deepEqual(await bob.next(), { type: 'chat', name: 'Alice', text: 'hi "there" ✔' });
});

test('chat loses formatting codes and line breaks', async (t) => {
	const { alice, bob } = await aliceAndBob(t);
	alice.send({ type: 'chat', id: 1, text: '§cred\nline' });
	assert.equal((await bob.next()).text, 'credline');
});

test('pings carry the sender the relay knows, not one the message claims', async (t) => {
	const { alice, bob } = await aliceAndBob(t);
	alice.send({ type: 'ping', uuid: BOB, name: 'Fake', dimension: 'minecraft:overworld', x: 1.5, y: -60, z: 3, color: 0x55ccff });
	const expected = { type: 'ping', uuid: ALICE, name: 'Alice', dimension: 'minecraft:overworld', x: 1.5, y: -60, z: 3, color: 0x55ccff };
	assert.deepEqual(await bob.next(), expected);
	assert.deepEqual(await alice.next(), expected);
});

test('a new hello replaces the old identity', async (t) => {
	const { alice, bob } = await aliceAndBob(t);
	const offline = '00000000-0000-3000-8000-0000000000bb';
	bob.send({ type: 'hello', uuid: offline, name: 'Bob' });
	assert.deepEqual(await alice.next(), { type: 'friends', uuids: [offline], names: ['Bob'] });
});

test('friends are told when someone leaves', async (t) => {
	const { alice, bob } = await aliceAndBob(t);
	bob.socket.close();
	assert.deepEqual(await alice.next(), { type: 'friends', uuids: [], names: [] });
});

test('a connection that stops answering is dropped', async (t) => {
	const url = await relay(t, { heartbeatMs: 100 });
	const alice = await join(url, ALICE, 'Alice');
	await alice.next();
	await join(url, BOB, 'Bob', { autoPong: false });
	assert.deepEqual(await alice.next(), { type: 'friends', uuids: [BOB], names: ['Bob'] });
	assert.deepEqual(await alice.next(), { type: 'friends', uuids: [], names: [] });
	assert.equal(alice.socket.readyState, WebSocket.OPEN);
});

test('ignores junk and anyone who has not said hello', async (t) => {
	const { url, alice, bob } = await aliceAndBob(t);
	const stranger = await join(url);
	stranger.send({ type: 'chat', id: 1, text: 'who am I' });
	for (const junk of ['not json', 'null', '[]', '5', { type: 'chat', text: 5 }, { type: 'chat', text: '' },
		{ type: 'ping', dimension: 'a', x: 'b', y: 0, z: 0, color: 0 }, { type: 'ping', dimension: 'a', x: 0, y: 0, z: 0, color: -1 },
		{ type: 'hello', uuid: 'x', name: 'Bob' }, { type: 'hello', uuid: ALICE, name: 'two words' }, { type: 'hello', uuid: ALICE }, { type: 'nope' },
		{ type: 'view', name: 5 }, { type: 'inventory', slots: 'x', held: 0 }, { type: 'inventory', slots: [], held: 0 }, { type: 'inventory', slots: {}, held: 9 },
		{ type: 'share' }, { type: 'share', data: null }, { type: 'share', data: 'x' }]) {
		alice.send(junk);
	}
	alice.send({ type: 'chat', id: 2, text: 'still here' });
	assert.equal((await bob.next()).text, 'still here');
	assert.equal(bob.inbox.length, 0);
});

const ITEMS = { 0: { id: 'minecraft:stone', count: 3 }, 40: null };

test('an inventory goes only to the friends looking at it', async (t) => {
	const { url, alice, bob } = await aliceAndBob(t);
	const carol = await join(url, '00000000-0000-0000-0000-00000000000c', 'Carol');
	for (const friend of [alice, bob, carol]) await friend.next();

	alice.send({ type: 'view', name: 'Bob' });
	assert.deepEqual(await bob.next(), { type: 'viewed', on: true });
	bob.send({ type: 'inventory', name: 'Carol', slots: ITEMS, held: 2 });
	assert.deepEqual(await alice.next(), { type: 'inventory', name: 'Bob', slots: ITEMS, held: 2 });
	bob.send({ type: 'inventory', slots: null });
	assert.deepEqual(await alice.next(), { type: 'inventory', name: 'Bob', slots: null });

	alice.send({ type: 'view' });
	assert.deepEqual(await bob.next(), { type: 'viewed', on: false });
	bob.send({ type: 'inventory', slots: ITEMS, held: 0 });
	bob.send({ type: 'chat', id: 1, text: 'done' });
	assert.equal((await alice.next()).text, 'done');
	assert.equal((await carol.next()).text, 'done');
});

test('a friend is told until the last one stops looking, also when that one leaves', async (t) => {
	const { url, alice, bob } = await aliceAndBob(t);
	const carol = await join(url, '00000000-0000-0000-0000-00000000000c', 'Carol');
	await bob.next();
	alice.send({ type: 'view', name: 'Bob' });
	assert.deepEqual(await bob.next(), { type: 'viewed', on: true });
	carol.send({ type: 'view', name: 'Bob' });
	assert.deepEqual(await bob.next(), { type: 'viewed', on: true });
	alice.send({ type: 'view' });
	assert.deepEqual(await bob.next(), { type: 'viewed', on: true });
	carol.socket.close();
	assert.equal((await bob.next()).type, 'friends');
	assert.deepEqual(await bob.next(), { type: 'viewed', on: false });
});

test('looking goes on after a repeated hello and after the friend reconnects', async (t) => {
	const { url, alice, bob } = await aliceAndBob(t);
	alice.send({ type: 'view', name: 'Bob' });
	assert.deepEqual(await bob.next(), { type: 'viewed', on: true });
	alice.send({ type: 'hello', uuid: ALICE, name: 'Alice' });
	assert.equal((await bob.next()).type, 'friends');
	bob.socket.close();
	const again = await join(url, BOB, 'Bob');
	assert.equal((await again.next()).type, 'friends');
	assert.deepEqual(await again.next(), { type: 'viewed', on: true });
});

test('a full inventory of big items fits', async (t) => {
	const { alice, bob } = await aliceAndBob(t);
	alice.send({ type: 'view', name: 'Bob' });
	await bob.next();
	const slots = Object.fromEntries(Array.from({ length: 41 }, (_, slot) => [slot, { id: 'x'.repeat(16000) }]));
	bob.send({ type: 'inventory', slots, held: 0 });
	assert.deepEqual((await alice.next()).slots, slots);
});

test('shared data goes to everyone else, or only to the friend it names', async (t) => {
	const { url, alice, bob } = await aliceAndBob(t);
	const carol = await join(url, '00000000-0000-0000-0000-00000000000c', 'Carol');
	for (const friend of [alice, bob, carol]) await friend.next();

	alice.send({ type: 'share', from: 'Carol', data: { kind: 'chests', chests: [1] } });
	const expected = { type: 'share', from: 'Alice', data: { kind: 'chests', chests: [1] } };
	assert.deepEqual(await bob.next(), expected);
	assert.deepEqual(await carol.next(), expected);

	alice.send({ type: 'share', to: 'Carol', data: { kind: 'want' } });
	assert.deepEqual(await carol.next(), { type: 'share', from: 'Alice', data: { kind: 'want' } });
	alice.send({ type: 'chat', id: 1, text: 'done' });
	assert.equal((await bob.next()).text, 'done');
	assert.equal((await alice.next()).text, 'done');
});
