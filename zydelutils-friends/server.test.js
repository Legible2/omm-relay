const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { WebSocket } = require('ws');
const crypto = require('node:crypto');
const { startRelay, hashPassword, hashAdmin, serverId } = require('./server.js');
const { signedText, signedAdminsText } = require('./list.js');

const ALICE = '00000000-0000-0000-0000-00000000000a';
const BOB = '00000000-0000-0000-0000-00000000000b';
const CAROL = '00000000-0000-0000-0000-00000000000c';
const BOSS = '00000000-0000-0000-0000-0000000000ad';
const PASSWORD = 'pässword 1';
const DAVE = '00000000-0000-0000-0000-0000000000ff';
const PLAYERS = [{ id: ALICE, name: 'Alice' }, { id: BOB, name: 'Bob' }, { id: CAROL, name: 'Carol' }];

const rsa = () => crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const MOJANG = rsa();
const BOSS_KEYS = rsa();

// Stands in for Mojang: knows who has proven which server ID, and what the accounts are called.
function mojang() {
	const joined = new Map();
	const names = new Map([[BOSS, 'Boss'], ...PLAYERS.map(({ id, name }) => [id, name])]);
	return {
		joined, names,
		async hasJoined(name, id) {
			const account = joined.get(id);
			return account?.name === name ? account : null;
		},
		nameOf: async (id) => names.get(id) ?? null,
		certificateKeys: async () => [MOJANG.publicKey],
	};
}

function signedList(players, { admins, text = signedText, guests = [], version = Date.now(), admin = BOSS, keys = BOSS_KEYS, certifier = MOJANG, keyExpiresAt = Date.now() + 1e8 } = {}) {
	const key = keys.publicKey.export({ format: 'der', type: 'spki' });
	const owner = Buffer.alloc(24);
	owner.write(admin.replaceAll('-', ''), 'hex');
	owner.writeBigInt64BE(BigInt(keyExpiresAt), 16);
	return {
		version, players, guests, admins, admin, key: key.toString('base64'), keyExpiresAt,
		keySignature: crypto.sign('sha1', Buffer.concat([owner, key]), certifier.privateKey).toString('base64'),
		signature: crypto.sign('sha256', Buffer.from(text({ version, players, guests })), keys.privateKey).toString('base64'),
	};
}
const signedAdmins = (players, options) => signedList(players, { ...options, text: signedAdminsText });
const EVERYONE = signedList(PLAYERS);

async function relay(t, options = {}) {
	const accounts = options.mojang ?? mojang();
	const running = startRelay({ passwordHash: hashPassword(PASSWORD), adminHash: hashAdmin('Boss'), port: 0, mojang: accounts, ...options });
	await once(running.server, 'listening');
	t.after(() => running.stop());
	const url = `ws://localhost:${running.server.address().port}`;
	joinedAt.set(url, accounts.joined);
	return url;
}
const joinedAt = new Map();

function dial(url, password, options = {}) {
	const headers = password === undefined ? {} : { Authorization: 'Bearer ' + Buffer.from(password).toString('base64') };
	return new WebSocket(url, { headers, ...options });
}

// A connection that keeps everything it receives; next() returns the messages in order.
async function connect(url, options) {
	const socket = dial(url, PASSWORD, options);
	const inbox = [];
	const waiting = [];
	socket.on('message', (data, isBinary) => {
		const message = isBinary ? { type: 'picture', data: data.toString() } : JSON.parse(data);
		if (socket.quiet && message.type === 'access') return;
		if (waiting.length) waiting.shift()(message);
		else inbox.push(message);
	});
	await once(socket, 'open');
	return {
		socket,
		inbox,
		send: (message) => socket.send(typeof message === 'string' ? message : JSON.stringify(message)),
		next: () => inbox.length ? Promise.resolve(inbox.shift()) : new Promise((resolve) => waiting.push(resolve)),
	};
}

// Logs in the way the mod does, and returns what the relay says about it as "access".
async function login(url, id, name, { list, build, ...options } = {}) {
	const player = await connect(url, options);
	const { type, challenge } = await player.next();
	assert.equal(type, 'challenge');
	joinedAt.get(url).set(serverId(challenge), { id, name });
	player.send({ type: 'login', name, list, build });
	player.access = await player.next();
	return player;
}

// A friend who is on the list.
async function join(url, uuid, name, options) {
	const friend = await login(url, uuid, name, { list: EVERYONE, ...options });
	assert.equal(friend.access.allowed, true);
	friend.socket.quiet = true;
	friend.send({ type: 'hello', uuid });
	return friend;
}

const LISTED = ['friends', 'pings', 'inventories', 'chests', 'kills', 'log', 'emotes'];
// Whitelisted players have all parts, but the games and the leaderboard only if the admin switched them on.
const friends = (...people) => ({ type: 'friends', friends: people.map(([uuid, name, parts = LISTED, also = []]) => ({ uuid, name, parts, also })) });
const namesIn = (message) => message.friends.map((friend) => friend.name);

async function aliceAndBob(t, options) {
	const url = await relay(t, options);
	const alice = await join(url, ALICE, 'Alice');
	assert.deepEqual(await alice.next(), friends());
	const bob = await join(url, BOB, 'Bob');
	assert.deepEqual(await alice.next(), friends([BOB, 'Bob']));
	assert.deepEqual(await bob.next(), friends([ALICE, 'Alice']));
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
	assert.throws(() => startRelay({ passwordHash: hashPassword(PASSWORD), port: 0 }), /admin/);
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
	assert.deepEqual(await alice.next(), friends([offline, 'Bob']));
});

test('friends are told when someone leaves', async (t) => {
	const { alice, bob } = await aliceAndBob(t);
	bob.socket.close();
	assert.deepEqual(await alice.next(), friends());
});

test('a connection that stops answering is dropped', async (t) => {
	const url = await relay(t, { heartbeatMs: 100 });
	const alice = await join(url, ALICE, 'Alice');
	await alice.next();
	await join(url, BOB, 'Bob', { autoPong: false });
	assert.deepEqual(await alice.next(), friends([BOB, 'Bob']));
	assert.deepEqual(await alice.next(), friends());
	assert.equal(alice.socket.readyState, WebSocket.OPEN);
});

test('ignores junk and anyone who has not said hello', async (t) => {
	const { url, alice, bob } = await aliceAndBob(t);
	const stranger = await connect(url);
	stranger.send({ type: 'chat', id: 1, text: 'who am I' });
	for (const junk of ['not json', 'null', '[]', '5', { type: 'chat', text: 5 }, { type: 'chat', text: '' },
		{ type: 'ping', dimension: 'a', x: 'b', y: 0, z: 0, color: 0 }, { type: 'ping', dimension: 'a', x: 0, y: 0, z: 0, color: -1 },
		{ type: 'hello', uuid: 'x', name: 'Bob' }, { type: 'hello', name: 'Bob' }, { type: 'nope' }, { type: 'login', name: 'Bob' }, { type: 'list', list: EVERYONE }, { type: 'scare', id: BOB }, { type: 'scared' },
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
	const carol = await join(url, CAROL, 'Carol');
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
	const carol = await join(url, CAROL, 'Carol');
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
	const carol = await join(url, CAROL, 'Carol');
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

// What the admin chooses for players who are not whitelisted

const USUAL = {
	friends: 'off', chat: 'off', pings: 'off', inventories: 'off', chests: 'off', kills: 'off', log: 'off', map: 'off', emotes: 'off', rally: 'real',
	games: 'off', leaderboard: 'off',
};
const PLACE = { server: 'play.example.net', world: 'one', dimension: 'minecraft:overworld', x: 1, y: 2, z: -3, color: 0x55ccff };

/** Alice, Bob and the admin, and Dave with these choices. Whatever they got so far is gone. */
async function withDave(t, choices, others = []) {
	const guests = [...others, { id: DAVE, name: 'Dave', choices }];
	const { url, alice, bob } = await aliceAndBob(t);
	const dave = await login(url, DAVE, 'Dave', { list: signedList(PLAYERS, { guests, version: Date.now() + 1000 }) });
	dave.send({ type: 'hello', uuid: DAVE });
	const everyone = { alice, bob, dave };
	await heard(everyone);
	return { url, everyone, ...everyone };
}

/** What each of them hears until the relay has answered all they sent. */
async function heard(everyone) {
	for (const { socket } of Object.values(everyone)) {
		socket.ping();
		await once(socket, 'pong');
	}
	for (const { socket } of Object.values(everyone)) { // now also what the last ones caused for the first ones
		socket.ping();
		await once(socket, 'pong');
	}
	return Object.fromEntries(Object.entries(everyone).map(([name, { inbox }]) => [name, inbox.splice(0)]));
}

const EXAMPLES = {
	friends: { type: 'share', data: { kind: 'where', where: { x: 1 } } },
	chat: { type: 'chat', id: 1, text: 'hi' },
	pings: { type: 'ping', dimension: 'minecraft:overworld', x: 1, y: 2, z: 3, color: 5 },
	inventories: { type: 'share', data: { kind: 'status', status: {} } },
	chests: { type: 'share', data: { kind: 'chests', chests: [] } },
	kills: { type: 'share', data: { kind: 'kills', kills: [] } },
	log: { type: 'share', data: { kind: 'said', said: [] } },
	emotes: { type: 'share', data: { kind: 'emote', emote: {} } },
	rally: { type: 'share', data: { kind: 'rally', rally: PLACE } },
	games: { type: 'share', data: { kind: 'game', game: { do: 'hello' } } },
};
const MORE_EXAMPLES = [
	['pings', { type: 'share', data: { kind: 'drawing', drawing: { all: [] } } }],
	['friends', { type: 'share', data: { kind: 'logouts', logouts: {} } }],
];

for (const real of [...Object.keys(EXAMPLES), 'map', 'leaderboard']) {
	test(`someone with only "${real}" real gets and gives that and nothing else`, async (t) => {
		const playing = PLAYERS.map((player) => ({ ...player, choices: { games: 'real' } }));
		const { everyone, alice, dave } = await withDave(t, { rally: 'off', [real]: 'real' }, playing);
		for (const [part, example] of [...Object.entries(EXAMPLES), ...MORE_EXAMPLES]) {
			alice.send(example);
			const fromAlice = await heard(everyone);
			assert.equal(fromAlice.bob.length, 1, part + ' to Bob');
			assert.equal(fromAlice.dave.length, part === real ? 1 : 0, part + ' to Dave');
			dave.send(example);
			const fromDave = await heard(everyone);
			assert.equal(fromDave.alice.length, part === real ? 1 : 0, part + ' from Dave');
			assert.equal(fromDave.bob.length, part === real ? 1 : 0, part + ' from Dave');
		}
		alice.send({ type: 'hello', uuid: ALICE });
		const lists = await heard(everyone);
		const common = LISTED.includes(real) ? [[real]] : real === 'games' ? [[], ['games']] : null;
		assert.deepEqual(lists.alice.at(-1), friends([BOB, 'Bob', LISTED, ['games']], ...common ? [[DAVE, 'Dave', ...common]] : []));
		assert.deepEqual(lists.dave.at(-1), common ? friends([ALICE, 'Alice', ...common], [BOB, 'Bob', ...common]) : friends());
	});
}

test('the games and the leaderboard are off until the admin switches them on', async (t) => {
	const { url, everyone, alice, bob, dave } = await withDave(t, { friends: 'real', kills: 'real' });
	assert.deepEqual([bob.access.choices.games, bob.access.choices.leaderboard, dave.access.choices.games, dave.access.choices.leaderboard], ['off', 'off', 'off', 'off']);
	const admin = await boss(url);
	assert.deepEqual([admin.access.choices.games, admin.access.choices.leaderboard], ['real', 'real']);
	alice.send(EXAMPLES.games);
	assert.deepEqual(await heard(everyone), { alice: [], bob: [], dave: [] });
});

test('the admin switches the games and the leaderboard on for whitelisted players', async (t) => {
	const { url, alice, bob } = await aliceAndBob(t);
	const admin = await boss(url);
	admin.socket.quiet = true;
	admin.send({ type: 'hello', uuid: BOSS });
	const all = { alice, bob, admin };
	await heard(all);
	alice.socket.quiet = bob.socket.quiet = false;
	let version = Date.now() + 1000;
	const choose = async (choices, players = PLAYERS) => {
		admin.send({ type: 'list', list: { version: version++, players, guests: [{ id: ALICE, name: 'Alice', choices: { games: 'real' } }, { id: BOB, name: 'Bob', choices }] } });
		return heard(all);
	};
	const hear = async (sender, message, kind) => {
		sender.send(message);
		return Object.entries(await heard(all)).filter(([, inbox]) => inbox.some(({ data }) => data?.kind === kind)).map(([name]) => name);
	};
	const totals = { type: 'share', data: { kind: 'totals', totals: {} } };

	const off = await choose({});
	assert.equal(off.bob[0].allowed, true);
	assert.equal(off.bob[0].choices.games, 'off');
	assert.equal(off.bob[0].choices.friends, 'real', 'the rest stays');
	assert.equal(off.alice[0].choices.games, 'real', 'only for Bob');
	assert.deepEqual(off.alice[1], friends([BOB, 'Bob'], [BOSS, 'Boss', LISTED, ['games']]));
	assert.deepEqual(await hear(alice, EXAMPLES.games, 'game'), ['admin']);
	assert.deepEqual(await hear(bob, EXAMPLES.games, 'game'), []);
	assert.deepEqual(await hear(alice, EXAMPLES.friends, 'where'), ['bob', 'admin']);

	const on = await choose({ games: 'real', leaderboard: 'real' });
	assert.deepEqual([on.bob[0].choices.leaderboard, on.alice[0].choices.leaderboard], ['real', 'off']);
	assert.deepEqual(on.admin.at(-1), friends([ALICE, 'Alice', LISTED, ['games']], [BOB, 'Bob', LISTED, ['games', 'leaderboard']]), 'so the admin sends Bob the numbers');
	assert.deepEqual(await hear(alice, EXAMPLES.games, 'game'), ['bob', 'admin']);
	assert.deepEqual(await hear(alice, totals, 'totals'), ['bob', 'admin']);
	assert.deepEqual(await hear(admin, totals, 'totals'), ['bob']);
	assert.deepEqual(await hear(bob, { ...totals, to: 'Alice' }, 'totals'), []);
	assert.deepEqual(await hear(admin, { ...totals, to: 'Alice' }, 'totals'), ['alice'], 'her own ones');

	await choose({});
	assert.deepEqual(await hear(alice, totals, 'totals'), ['admin']);
	assert.deepEqual(await hear(alice, EXAMPLES.games, 'game'), ['admin'], 'as usual again');
	const chosen = await choose({ friends: 'off', kills: 'fake' });
	assert.deepEqual([chosen.bob[0].allowed, chosen.bob[0].choices.friends, chosen.bob[0].choices.kills], [true, 'off', 'fake'], 'he stays whitelisted');
	assert.deepEqual([chosen.bob[0].choices.chests, chosen.bob[0].choices.rally, chosen.bob[0].choices.games], ['real', 'real', 'off'], 'the rest is as usual');
	assert.deepEqual(chosen.alice[1], friends([BOB, 'Bob', LISTED.filter((part) => !['friends', 'kills'].includes(part))], [BOSS, 'Boss', LISTED, ['games']]));
	assert.deepEqual(await hear(alice, EXAMPLES.friends, 'where'), ['admin']);
	assert.deepEqual(await hear(bob, EXAMPLES.friends, 'where'), [], 'nor does he give it');
	assert.deepEqual(await hear(alice, EXAMPLES.chests, 'chests'), ['bob', 'admin']);
	await choose({});
	assert.deepEqual(await hear(alice, EXAMPLES.friends, 'where'), ['bob', 'admin'], 'and back');
});

test('a relay that forgot the list still knows what whitelisted players get', async (t) => {
	const url = await relay(t);
	const list = signedList(PLAYERS, { guests: [{ id: BOB, name: 'Bob', choices: { games: 'real', leaderboard: 'real' } }] });
	const alice = await login(url, ALICE, 'Alice', { list });
	assert.deepEqual([alice.access.choices.games, alice.access.choices.leaderboard], ['off', 'off']);
	const bob = await login(url, BOB, 'Bob');
	assert.deepEqual([bob.access.allowed, bob.access.choices.games, bob.access.choices.leaderboard], [true, 'real', 'real']);
});

test('the numbers for the leaderboard only go to and from the admin', async (t) => {
	const { url, everyone, alice, dave } = await withDave(t, { kills: 'real' });
	const admin = await boss(url);
	admin.send({ type: 'hello', uuid: BOSS });
	await heard({ ...everyone, admin });
	const totals = { type: 'share', data: { kind: 'totals', totals: {} } };
	const whoHears = async (sender, message) => {
		sender.send(message);
		return Object.entries(await heard({ ...everyone, admin })).filter(([, inbox]) => inbox.some(({ data }) => data?.kind === 'totals')).map(([name]) => name);
	};
	assert.deepEqual(await whoHears(alice, totals), ['admin']);
	assert.deepEqual(await whoHears(alice, { ...totals, to: 'Bob' }), []);
	assert.deepEqual(await whoHears(dave, totals), ['admin']);
	assert.deepEqual(await whoHears(admin, { ...totals, to: 'Bob' }), ['bob']);
});

test('everyone sees a rally, whitelisted or not, unless the admin switched it off', async (t) => {
	const { url, everyone, alice, dave } = await withDave(t, { chat: 'real' });
	const eve = await login(url, '00000000-0000-0000-0000-0000000000ee', 'Eve');
	eve.send({ type: 'hello', uuid: '00000000-0000-0000-0000-0000000000ee' });
	const all = { ...everyone, eve };
	await heard(all);
	const expected = (from) => [{ type: 'share', from, data: { kind: 'rally', rally: PLACE } }];
	alice.send({ type: 'share', data: { kind: 'rally', rally: { ...PLACE, health: 5, more: 'x' } } });
	assert.deepEqual(await heard(all), { alice: [], bob: expected('Alice'), dave: expected('Alice'), eve: expected('Alice') });
	eve.send({ type: 'share', data: { kind: 'rally', rally: PLACE } });
	assert.deepEqual(await heard(all), { alice: expected('Eve'), bob: expected('Eve'), dave: expected('Eve'), eve: [] });
	eve.send({ type: 'share', data: { kind: 'rally', rally: PLACE } });
	assert.deepEqual((await heard(all)).bob, [], 'too soon after the last one');
	const broken = [null, 5, {}, { ...PLACE, x: 1.5 }, { ...PLACE, y: 1e9 }, { ...PLACE, z: '3' }, { ...PLACE, world: undefined }, { ...PLACE, world: 'x'.repeat(300) },
		{ ...PLACE, server: 7 }, { ...PLACE, dimension: null }, { ...PLACE, color: -1 }, { ...PLACE, color: undefined }];
	for (const rally of broken) dave.send({ type: 'share', data: { kind: 'rally', rally } });
	assert.deepEqual((await heard(all)).bob, []);
	dave.send({ type: 'share', data: { kind: 'rally', rally: { ...PLACE, server: undefined } } });
	assert.equal((await heard(all)).bob.length, 1);
});

test('what the admin chooses counts at once, and goes away when someone is whitelisted', async (t) => {
	const { url, everyone, alice, dave } = await withDave(t, {});
	const admin = await boss(url);
	assert.deepEqual(admin.access.list.guests, [{ id: DAVE, name: 'Dave', choices: {} }]);
	admin.socket.quiet = true;
	const version = admin.access.list.version;
	const choose = async (step, choices, players = PLAYERS) => {
		admin.send({ type: 'list', list: { version: version + step, players, guests: choices ? [{ id: DAVE, name: 'Dave', choices }] : [] } });
		await heard({ admin });
		return heard(everyone);
	};

	const first = await choose(1, { inventories: 'real', chat: 'off' });
	assert.deepEqual(first.dave[0], { type: 'access', allowed: false, admin: false, owner: false, choices: { ...USUAL, inventories: 'real', chat: 'off' } });
	assert.deepEqual(first.dave[1], friends([ALICE, 'Alice', ['inventories']], [BOB, 'Bob', ['inventories']]));
	dave.send({ type: 'view', name: 'Alice' });
	assert.deepEqual((await heard(everyone)).alice, [{ type: 'viewed', on: true }]);
	alice.send({ type: 'inventory', slots: {}, held: 1 });
	assert.equal((await heard(everyone)).dave.length, 1);

	const second = await choose(2, { inventories: 'fake' });
	assert.deepEqual(second.alice.at(-1), { type: 'viewed', on: false });
	assert.deepEqual(second.dave, [{ type: 'access', allowed: false, admin: false, owner: false, choices: { ...USUAL, inventories: 'fake' } }, friends()]);
	alice.send({ type: 'inventory', slots: {}, held: 2 });
	assert.deepEqual((await heard(everyone)).dave, []);

	const third = await choose(3, null, [...PLAYERS, { id: DAVE, name: 'Dave' }]);
	assert.equal(third.dave[0].allowed, true);
	assert.deepEqual([...new Set(Object.values(third.dave[0].choices))], ['real', 'off']);
	assert.deepEqual([third.dave[0].choices.games, third.dave[0].choices.leaderboard], ['off', 'off']);
	assert.deepEqual(third.dave[1], friends([ALICE, 'Alice'], [BOB, 'Bob']));
	const fourth = await choose(4, null);
	assert.deepEqual(fourth.dave[0].choices, USUAL);
	assert.equal(fourth.dave[0].list, undefined);
});

test('a relay that forgot the list also gets the choices back from a friend', async (t) => {
	const url = await relay(t);
	await login(url, ALICE, 'Alice', { list: signedList(PLAYERS, { guests: [{ id: DAVE, name: 'Dave', choices: { rally: 'off', kills: 'real', chat: 'real' } }] }) });
	const dave = await login(url, DAVE, 'Dave');
	assert.deepEqual(dave.access.choices, { ...USUAL, rally: 'off', kills: 'real', chat: 'real' });
});

// Who may use the mod

const boss = (url, options) => login(url, BOSS, 'Boss', options);

test('a login that Mojang does not know is refused, and so is one while Mojang is down', async (t) => {
	const url = await relay(t);
	const liar = await connect(url);
	await liar.next();
	liar.send({ type: 'login', name: 'Boss', list: EVERYONE });
	assert.equal((await liar.next()).type, 'loginFailed');

	const down = await relay(t, { mojang: { ...mojang(), hasJoined: async () => { throw new Error('down'); } } });
	const player = await login(down, ALICE, 'Alice');
	assert.equal(player.access.type, 'loginFailed');
	assert.match(player.access.reason, /reached/);
});

test('someone who is not on the list hears nothing, is not seen, and still gets answers', async (t) => {
	const { url, alice } = await aliceAndBob(t);
	const stranger = await login(url, DAVE, 'Dave', { list: EVERYONE });
	assert.deepEqual(stranger.access, { type: 'access', allowed: false, admin: false, owner: false, choices: USUAL });
	stranger.send({ type: 'hello', uuid: ALICE, name: 'Boss' });
	assert.deepEqual(await stranger.next(), friends());
	assert.deepEqual(await alice.next(), friends([BOB, 'Bob']));
	stranger.send({ type: 'chat', id: 1, text: 'let me in' });
	stranger.send({ type: 'share', data: { kind: 'chests' } });
	stranger.send({ type: 'share', data: { kind: 'something new' } });
	stranger.send({ type: 'view', name: 'Alice' });
	alice.send({ type: 'chat', id: 2, text: 'secret' });
	alice.send({ type: 'share', data: { kind: 'something new' } });
	assert.equal((await alice.next()).text, 'secret');
	stranger.send({ type: 'hello', uuid: ALICE });
	assert.deepEqual(await stranger.next(), friends());
	assert.deepEqual(stranger.inbox, []);
});

test('the name is the one of the account, whatever the hello says', async (t) => {
	const { alice, bob } = await aliceAndBob(t);
	bob.send({ type: 'hello', uuid: BOB, name: 'Boss' });
	assert.deepEqual(namesIn(await alice.next()), ['Bob']);
});

test('while there is no list, everything but rallies is off for strangers', async (t) => {
	const url = await relay(t);
	const alice = await login(url, ALICE, 'Alice');
	assert.equal(alice.access.allowed, false);
	assert.equal(alice.access.choices.friends, 'off');
	assert.equal(alice.access.choices.rally, 'real');
	alice.send({ type: 'hello', uuid: ALICE });
	assert.deepEqual(await alice.next(), friends());
	const admin = await boss(url);
	admin.send({ type: 'hello', uuid: BOSS });
	assert.deepEqual(await admin.next(), friends());
	alice.send({ type: 'chat', id: 1, text: 'hello?' });
	alice.send({ type: 'hello', uuid: ALICE });
	assert.deepEqual(await alice.next(), friends());
	assert.deepEqual(admin.inbox.filter((message) => message.type === 'chat'), []);
});

test('while there is no list, someone who brings one that cannot be checked is told nothing', async (t) => {
	const url = await relay(t);
	const alice = await login(url, ALICE, 'Alice', { list: { version: 5, players: [{ id: ALICE, name: 'Alice' }] } });
	assert.equal(alice.access.allowed, null); // so their mod stays as it was and keeps the list
	assert.equal(alice.access.choices, undefined);
	alice.send({ type: 'hello', uuid: ALICE });
	assert.equal((await alice.next()).allowed, null);
	const bob = await login(url, BOB, 'Bob', { list: EVERYONE });
	assert.equal(bob.access.allowed, true);
	assert.equal((await alice.next()).allowed, true);
});

test('without a list only the admin gets in, and adding and removing works at once', async (t) => {
	const url = await relay(t);
	const alice = await login(url, ALICE, 'Alice', { build: '0123456789abcdef' });
	assert.equal(alice.access.allowed, false);
	const admin = await boss(url);
	assert.equal(admin.access.allowed, true);
	assert.equal(admin.access.admin, true);
	const [waiting] = admin.access.waiting;
	assert.deepEqual({ ...waiting, seenAt: 0 }, { id: ALICE, name: 'Alice', build: '0123456789abcdef', seenAt: 0, online: true });
	admin.socket.quiet = true;

	admin.send({ type: 'hello', uuid: BOSS });
	await admin.next();
	admin.send({ type: 'list', list: { version: 5, players: [{ id: ALICE, name: 'Alice' }] } });
	const added = await alice.next();
	assert.equal(added.allowed, true);
	assert.deepEqual(added.list.players, [{ id: ALICE, name: 'Alice' }]);
	assert.deepEqual(namesIn(await admin.next()), []);
	alice.send({ type: 'hello', uuid: ALICE });
	assert.deepEqual(namesIn(await admin.next()), ['Alice']);
	assert.deepEqual(namesIn(await alice.next()), ['Boss']);

	admin.send({ type: 'list', list: { version: 6, players: [] } });
	assert.deepEqual(namesIn(await admin.next()), []);
	assert.equal((await alice.next()).allowed, false);
	assert.deepEqual(namesIn(await alice.next()), []);
	alice.send({ type: 'chat', id: 1, text: 'still here?' });
	admin.send({ type: 'chat', id: 2, text: 'gone' });
	assert.equal((await admin.next()).text, 'gone');
	assert.deepEqual(alice.inbox, []);
});

test('nobody but the admin can change the list', async (t) => {
	const url = await relay(t);
	const thief = { id: '00000000-0000-0000-0000-0000000000ff', name: 'Thief' };
	const own = rsa();
	const later = { version: Date.now() + 1000 };
	const forged = {
		'own keys': signedList([thief], { ...later, keys: own, certifier: own }),
		'own account': signedList([thief], { ...later, admin: thief.id, keys: own }),
		'changed players': { ...signedList(PLAYERS, later), players: [...PLAYERS, thief] },
		'another account in it': { ...signedList([thief], { ...later, admin: thief.id, keys: own }), admin: BOSS },
		'changed choices': { ...signedList([], { ...later, guests: [{ id: thief.id, name: 'Thief', choices: { map: 'real' } }] }), guests: [{ id: thief.id, name: 'Thief', choices: { chat: 'real' } }] },
		'an added choice': { ...signedList([], later), guests: [{ id: thief.id, name: 'Thief', choices: { chat: 'real' } }] },
		'an unknown choice': signedList([], { ...later, guests: [{ id: thief.id, name: 'Thief', choices: { emotes: 'fake' } }] }),
		'an unknown part': signedList([], { ...later, guests: [{ id: thief.id, name: 'Thief', choices: { toString: 'real' } }] }),
		'no signature': { version: later.version, players: [thief] },
		'a key that ran out': signedList([thief], { ...later, keyExpiresAt: Date.now() - 1000 }),
		'the far future': signedList([thief], { version: Date.now() + 1e12, keyExpiresAt: Date.now() + 1e13 }),
		'nonsense': { version: 1, players: [{ id: 'x', name: 5 }], admin: 7 },
	};
	const accounts = mojang();
	accounts.names.set(thief.id, 'Thief');
	const other = await relay(t, { mojang: accounts });
	for (const [how, list] of Object.entries(forged)) {
		for (const target of [url, other]) {
			const player = await login(target, thief.id, thief.name, { list });
			assert.equal(player.access.allowed, null, how);
			player.send({ type: 'list', list });
			player.send({ type: 'hello', uuid: thief.id });
			assert.equal((await player.next()).allowed, null, how);
			player.socket.close();
		}
	}
});

test('a relay that forgot the list gets it back from a friend, and the newest one counts', async (t) => {
	const url = await relay(t);
	const old = signedList([...PLAYERS], { version: 1000 });
	const newer = signedList([{ id: ALICE, name: 'Alice' }], { version: 2000 });
	const bob = await login(url, BOB, 'Bob', { list: old });
	assert.equal(bob.access.allowed, true);
	const alice = await login(url, ALICE, 'Alice', { list: newer });
	assert.equal(alice.access.allowed, true);
	assert.equal((await bob.next()).allowed, false);
	const again = await login(url, BOB, 'Bob', { list: old });
	assert.equal(again.access.allowed, false);
});

test('the admin still hears of strangers who left', async (t) => {
	const url = await relay(t);
	const stranger = await login(url, CAROL, 'Carol', { build: 'not a build' });
	stranger.socket.close();
	await once(stranger.socket, 'close');
	const admin = await boss(url);
	assert.equal(admin.access.waiting.length, 1);
	assert.equal(admin.access.waiting[0].online, false);
	assert.equal(admin.access.waiting[0].build, undefined);
});

test('a jump scare comes only from the admin, to anyone else, and is answered once', async (t) => {
	const { url, alice, bob } = await aliceAndBob(t);
	const stranger = await login(url, DAVE, 'Stranger');
	const admin = await boss(url);
	admin.socket.quiet = true;
	alice.send({ type: 'scare', id: '00000000-0000-0000-0000-0000000000ff' });
	stranger.send({ type: 'scared' });
	admin.send({ type: 'scare', id: BOSS });
	admin.send({ type: 'scare', id: '00000000-0000-0000-0000-0000000000ff' });
	assert.deepEqual(await stranger.next(), { type: 'scare' });
	stranger.send({ type: 'scared' });
	stranger.send({ type: 'scared' });
	assert.deepEqual(await admin.next(), { type: 'scared', name: 'Stranger' });
	stranger.send({ type: 'hello', uuid: ALICE });
	assert.deepEqual(await stranger.next(), friends());
	assert.deepEqual([admin.inbox, stranger.inbox], [[], []]);

	await heard({ alice, bob }); // that a stranger said hello
	alice.send({ type: 'scare', id: BOB });
	admin.send({ type: 'scare', id: BOB });
	assert.deepEqual(await bob.next(), { type: 'scare' }, 'whitelisted players as well');
	bob.send({ type: 'scared' });
	assert.deepEqual(await admin.next(), { type: 'scared', name: 'Bob' });
	assert.deepEqual([alice.inbox, bob.inbox, stranger.inbox], [[], [], []]);
});

test('the admin hears who is online, whitelisted or not, and nobody else does', async (t) => {
	const { url, alice, bob } = await aliceAndBob(t);
	const admin = await boss(url);
	assert.deepEqual([...admin.access.online].sort(), [ALICE, BOB, BOSS].sort());
	assert.deepEqual([alice.access.online, bob.access.online], [undefined, undefined]);
});

const COMMAND = { id: 5, to: 'Bob', text: '/spawn', admin: BOSS, key: 'k', keyExpiresAt: 9, keySignature: 's', signature: 't' };

test('a command comes only from the admin, goes only to that friend, and is answered once', async (t) => {
	const { url, alice, bob } = await aliceAndBob(t);
	const admin = await boss(url);
	for (const one of [admin, alice, bob]) { one.socket.quiet = true; one.inbox.length = 0; }
	alice.send({ type: 'command', ...COMMAND });
	bob.send({ type: 'ran', id: 5, result: 'ran' });
	admin.send({ type: 'command', ...COMMAND, extra: 'x' });
	const { time, ...command } = await bob.next();
	assert.deepEqual(command, { type: 'command', ...COMMAND });
	assert.ok(Math.abs(Date.now() - time) < 5000);
	alice.send({ type: 'ran', id: 5, result: 'ran' });
	bob.send({ type: 'ran', id: 5, result: 'anything' });
	bob.send({ type: 'ran', id: 5, result: 'off' });
	bob.send({ type: 'ran', id: 5, result: 'ran' });
	assert.deepEqual(await admin.next(), { type: 'ran', id: 5, name: 'Bob', result: 'off' });
	bob.send({ type: 'hello', uuid: BOB });
	assert.equal((await bob.next()).type, 'friends');
	const commands = (one) => one.inbox.filter(({ type }) => type === 'command' || type === 'ran');
	assert.deepEqual([admin, alice, bob].map(commands), [[], [], []]);
});

test('no command reaches a stranger, someone who left or the admin', async (t) => {
	const { url } = await aliceAndBob(t);
	const stranger = await login(url, DAVE, 'Stranger');
	const admin = await boss(url);
	admin.socket.quiet = true;
	admin.inbox.length = 0;
	for (const to of ['Stranger', 'Carol', 'Boss']) {
		admin.send({ type: 'command', ...COMMAND, to });
		assert.deepEqual(await admin.next(), { type: 'ran', id: 5, name: to, result: 'gone' });
	}
	assert.deepEqual(stranger.inbox.filter(({ type }) => type === 'command'), []);
});

test('something that is not a command is dropped', async (t) => {
	const { url, bob } = await aliceAndBob(t);
	const admin = await boss(url);
	bob.socket.quiet = true;
	const wrong = [{ text: 'hello' }, { text: '/' }, { text: '/a\nb' }, { text: '/' + 'a'.repeat(256) }, { text: 5 }, { id: 'x' }, { to: 'a b' }, { admin: 'x' }, { key: 5 }, { signature: 'x'.repeat(5000) }];
	for (const change of wrong) admin.send({ type: 'command', ...COMMAND, ...change });
	admin.send({ type: 'command', ...COMMAND, id: 6 });
	let next;
	do next = await bob.next(); while (next.type !== 'command');
	assert.equal(next.id, 6);
});

test('an old version is told once that it is too old', async (t) => {
	const url = await relay(t);
	const old = await connect(url);
	await old.next();
	old.send({ type: 'hello', uuid: ALICE, name: 'Alice' });
	assert.match((await old.next()).text, /too old/);
	assert.deepEqual(await old.next(), { type: 'friends', uuids: [], names: [] });
	old.send({ type: 'hello', uuid: ALICE, name: 'Alice' });
	assert.deepEqual(await old.next(), { type: 'friends', uuids: [], names: [] });
});

// More admins than the owner

const BOB_KEYS = rsa();
const BOB_ADMIN = [{ id: BOB, name: 'Bob' }];
const isAccess = ({ type }) => type === 'access';

/** The owner, Alice, and Bob whom the owner made an admin. */
async function withBobAsAdmin(t) {
	const { url, alice, bob } = await aliceAndBob(t);
	const owner = await boss(url);
	const list = signedList(PLAYERS, { version: Date.now() + 1, admins: signedAdmins(BOB_ADMIN) });
	owner.send({ type: 'list', list, base: EVERYONE.version });
	while (!owner.access.list?.admins) owner.access = await owner.next();
	for (const one of [owner, alice, bob]) one.socket.quiet = true;
	alice.send({ type: 'hello', uuid: ALICE });
	await until(alice, ({ type }) => type === 'friends');
	for (const one of [owner, alice, bob]) one.inbox.length = 0;
	return { url, owner, alice, bob, list };
}

async function until(player, isIt) {
	let message;
	do message = await player.next(); while (!isIt(message));
	return message;
}

/** What someone is told about themselves when they change something, or offer a list. */
async function change(player, list, base) {
	player.socket.quiet = false;
	player.inbox.length = 0;
	player.send({ type: 'list', list, base });
	let access;
	do access = await until(player, isAccess); while (access.refused === undefined && access.list?.version !== list.version);
	return access;
}

test('the owner makes someone an admin, who then has everything', async (t) => {
	const { url, list } = await withBobAsAdmin(t);
	const bob = await login(url, BOB, 'Bob');
	assert.deepEqual([bob.access.admin, bob.access.owner, bob.access.choices.games, bob.access.choices.leaderboard], [true, false, 'real', 'real']);
	assert.deepEqual(bob.access.list.admins.players, BOB_ADMIN);
	assert.ok(bob.access.online.includes(ALICE) && Array.isArray(bob.access.waiting));
	const alice = await login(url, ALICE, 'Alice');
	assert.deepEqual([alice.access.admin, alice.access.owner, alice.access.online], [false, false, undefined]);
	assert.equal(alice.access.list.version, list.version);
	assert.deepEqual(alice.access.list.admins.players, BOB_ADMIN, 'so their mod can check who a command is from');
});

test('another admin can change the whitelist, but not who is an admin', async (t) => {
	const { url, bob, list } = await withBobAsAdmin(t);
	const mine = { admin: BOB, keys: BOB_KEYS };
	const without = signedList(PLAYERS.slice(1), { ...mine, version: list.version + 1 });
	assert.equal((await change(bob, without, list.version)).refused, undefined);
	assert.equal((await login(url, ALICE, 'Alice')).access.allowed, false);
	const later = { version: list.version + 1000 };
	const tries = {
		'signed by himself': signedAdmins([...BOB_ADMIN, { id: CAROL, name: 'Carol' }], { ...mine, ...later }),
		'in the name of the owner': { ...signedAdmins([...BOB_ADMIN, { id: CAROL, name: 'Carol' }], { ...mine, ...later }), admin: BOSS },
		'changed afterwards': { ...signedAdmins(BOB_ADMIN, later), players: [...BOB_ADMIN, { id: CAROL, name: 'Carol' }] },
		'the list of players instead': signedList([{ id: CAROL, name: 'Carol' }], later),
		'without a signature': { ...later, players: [{ id: CAROL, name: 'Carol' }] },
	};
	let version = without.version;
	for (const [how, admins] of Object.entries(tries)) {
		const next = signedList(PLAYERS, { ...mine, version: version + 1, admins });
		assert.deepEqual((await change(bob, next, version)).list.admins.players, BOB_ADMIN, how);
		version = next.version;
	}
	assert.equal((await login(url, CAROL, 'Carol')).access.admin, false);
});

test('a list that another admin did not really sign is refused', async (t) => {
	const { bob, list } = await withBobAsAdmin(t);
	const version = list.version + 1;
	const own = rsa();
	for (const wrong of [{ version, players: [] }, { ...signedList([], { version }), players: BOB_ADMIN }, signedList([], { version, admin: BOB, keys: own, certifier: own })]) {
		const answer = await change(bob, wrong, list.version);
		assert.deepEqual([answer.refused, answer.list.version], [version, list.version]);
	}
});

test('whoever is not an admin any more has nothing left of it, also after the relay forgot everything', async (t) => {
	const { url, owner, bob, list } = await withBobAsAdmin(t);
	const byBob = signedList(PLAYERS.slice(1), { admin: BOB, keys: BOB_KEYS, version: list.version + 1000 });
	await change(bob, byBob, list.version);
	const admins = signedAdmins([], { version: list.admins.version + 1 });
	const last = signedList(PLAYERS, { version: byBob.version + 1, admins });
	assert.equal((await change(owner, last, byBob.version)).refused, undefined);
	bob.inbox.length = 0;
	const answer = await login(url, BOB, 'Bob', { list: { ...byBob, admins: list.admins } });
	assert.deepEqual([answer.access.allowed, answer.access.admin, answer.access.choices.games], [true, false, 'off']);

	const restarted = await relay(t);
	const early = await login(restarted, BOB, 'Bob', { list: { ...byBob, version: last.version + 5000, admins: list.admins } });
	assert.equal(early.access.list, undefined, 'a changed list is no list');
	const again = await login(restarted, BOB, 'Bob', { list: { ...signedList([], { admin: BOB, keys: BOB_KEYS, version: last.version + 5000 }), admins: list.admins } });
	assert.equal(again.access.admin, true, 'nobody could tell the relay yet');
	const alice = await login(restarted, ALICE, 'Alice', { list: last });
	assert.deepEqual([alice.access.allowed, alice.access.list.version], [true, last.version], 'what Bob signed is gone, although it was newer');
	assert.equal((await login(restarted, BOB, 'Bob')).access.admin, false);
});

test('a relay that forgot everything gets a list from another admin back from a friend', async (t) => {
	const url = await relay(t);
	const admins = signedAdmins(BOB_ADMIN);
	const byBob = signedList(PLAYERS, { admin: BOB, keys: BOB_KEYS, admins });
	const alone = await login(url, ALICE, 'Alice', { list: { ...byBob, admins: undefined } });
	assert.equal(alone.access.allowed, null, 'nobody knows that Bob is an admin');
	assert.equal((await login(url, ALICE, 'Alice', { list: byBob })).access.allowed, true);
	assert.equal((await login(url, BOB, 'Bob')).access.admin, true);
});

test('two admins cannot undo what the other one did at the same moment', async (t) => {
	const { owner, bob, list } = await withBobAsAdmin(t);
	const first = signedList(PLAYERS.slice(0, 2), { version: list.version + 1 });
	const second = signedList(PLAYERS.slice(1), { version: list.version + 2, admin: BOB, keys: BOB_KEYS });
	assert.equal((await change(owner, first, list.version)).refused, undefined);
	const answer = await change(bob, second, list.version);
	assert.deepEqual([answer.refused, answer.list.version], [second.version, first.version]);
});

test('other admins can send commands and jump scares to friends, and only the owner can to admins', async (t) => {
	const { owner, alice, bob } = await withBobAsAdmin(t);
	const only = (one, type) => until(one, (message) => message.type === type);
	bob.send({ type: 'command', ...COMMAND, admin: BOB, to: 'Alice' });
	assert.equal((await only(alice, 'command')).admin, BOB);
	alice.send({ type: 'ran', id: 5, result: 'ran' });
	assert.deepEqual(await only(bob, 'ran'), { type: 'ran', id: 5, name: 'Alice', result: 'ran' });
	bob.send({ type: 'scare', id: ALICE });
	await only(alice, 'scare');
	alice.send({ type: 'scared' });
	assert.deepEqual(await only(bob, 'scared'), { type: 'scared', name: 'Alice' });
	assert.deepEqual(owner.inbox, [], 'the answers go to who asked');

	bob.send({ type: 'scare', id: BOSS });
	bob.send({ type: 'command', ...COMMAND, admin: BOB, to: 'Boss' });
	assert.equal((await only(bob, 'ran')).result, 'gone');
	assert.deepEqual(owner.inbox, []);
	owner.send({ type: 'command', ...COMMAND, to: 'Bob' });
	assert.equal((await only(bob, 'command')).text, '/spawn');
	owner.send({ type: 'scare', id: BOB });
	await only(bob, 'scare');
	assert.ok(!owner.access.waiting.some(({ id }) => id === BOB));
});

// Seeing someone's screen

const seen = (one) => until(one, ({ type }) => type === 'screen' || type === 'picture');
const picture = (one, text) => one.socket.send(Buffer.from(text), { binary: true });
const from = (id, name, message) => ({ type: 'screen', from: id, name, ...message });

test('an admin sees the screen of someone only after their yes, and until either of them stops it', async (t) => {
	const { owner, alice, bob } = await withBobAsAdmin(t);
	picture(alice, 'nobody asked');
	bob.send({ type: 'screen', do: 'ask', id: ALICE, text: 'say §4cheese\n' + 'x'.repeat(99) });
	assert.deepEqual(await seen(alice), from(BOB, 'Bob', { do: 'ask', text: 'say 4cheese' + 'x'.repeat(49) }));
	picture(alice, 'before the answer');
	alice.send({ type: 'screen', do: 'hidden', id: BOB, why: 'away' });
	alice.send({ type: 'screen', do: 'no', id: BOB });
	assert.deepEqual(await seen(bob), from(ALICE, 'Alice', { do: 'no' }));
	alice.send({ type: 'screen', do: 'yes', id: BOB }); // too late, he has to ask again
	picture(alice, 'after a no');

	bob.send({ type: 'screen', do: 'ask', id: ALICE });
	await seen(alice);
	alice.send({ type: 'screen', do: 'yes', id: BOB });
	assert.deepEqual(await seen(bob), from(ALICE, 'Alice', { do: 'yes' }));
	picture(alice, 'one');
	assert.deepEqual(await seen(bob), { type: 'picture', data: 'one' });
	alice.send({ type: 'screen', do: 'hidden', id: BOB, why: 'private' });
	assert.deepEqual(await seen(bob), from(ALICE, 'Alice', { do: 'hidden', why: 'private' }));
	picture(alice, 'x'.repeat(300_001));
	picture(alice, 'two');
	assert.deepEqual(await seen(bob), { type: 'picture', data: 'two' });
	bob.send({ type: 'screen', do: 'stop', id: ALICE });
	assert.deepEqual(await seen(alice), from(BOB, 'Bob', { do: 'stop' }));
	picture(alice, 'after the stop');
	bob.send({ type: 'screen', do: 'ask', id: ALICE });
	await seen(alice);
	alice.send({ type: 'screen', do: 'no', id: BOB, why: 'late' });
	assert.deepEqual(await seen(bob), from(ALICE, 'Alice', { do: 'no', why: 'late' }), 'and no picture before that');
	assert.deepEqual(owner.inbox, [], 'nobody else gets any of it');
});

test('nobody can ask to see the screen of an admin above them, and friends can not ask at all', async (t) => {
	const { owner, alice, bob } = await withBobAsAdmin(t);
	alice.send({ type: 'screen', do: 'ask', id: BOB });
	bob.send({ type: 'screen', do: 'ask', id: BOSS });
	assert.deepEqual(await seen(bob), { type: 'screen', from: BOSS, do: 'gone' });
	assert.deepEqual(owner.inbox, []);
	owner.send({ type: 'screen', do: 'ask', id: BOB });
	assert.deepEqual(await seen(bob), from(BOSS, 'Boss', { do: 'ask' }), 'the ask of Alice went nowhere');
	owner.send({ type: 'screen', do: 'ask', id: 'nonsense' });
	owner.send({ type: 'screen', do: 'ask', id: DAVE });
	assert.deepEqual(await seen(bob), from(BOSS, 'Boss', { do: 'stop' }), 'asking someone else ends it');
	assert.deepEqual(await seen(owner), { type: 'screen', from: DAVE, do: 'gone' });
});

test('someone who is not whitelisted is asked too', async (t) => {
	const { url } = await withBobAsAdmin(t);
	const dave = await login(url, DAVE, 'Dave');
	const bob = await login(url, BOB, 'Bob');
	bob.send({ type: 'screen', do: 'ask', id: DAVE });
	assert.deepEqual(await seen(dave), from(BOB, 'Bob', { do: 'ask' }));
	dave.send({ type: 'screen', do: 'yes', id: BOB });
	await seen(bob);
	picture(dave, 'one');
	assert.deepEqual(await seen(bob), { type: 'picture', data: 'one' });
});

test('watching ends for both when one of them leaves, and for an admin who is none anymore', async (t) => {
	const { url, owner, alice, bob, list } = await withBobAsAdmin(t);
	const watch = async (admin, id, name, player) => {
		admin.send({ type: 'screen', do: 'ask', id });
		await seen(player);
		player.send({ type: 'screen', do: 'yes', id: admin === bob ? BOB : BOSS });
		await seen(admin);
	};
	await watch(bob, ALICE, 'Alice', alice);
	alice.socket.close();
	assert.deepEqual(await seen(bob), from(ALICE, 'Alice', { do: 'gone' }));
	const again = await login(url, ALICE, 'Alice');
	await watch(bob, ALICE, 'Alice', again);
	const none = signedList(list.players, { admins: signedAdmins([], { version: Date.now() + 5000 }), version: Date.now() + 5000 });
	await change(owner, none, list.version);
	picture(again, 'one');
	assert.deepEqual(await seen(bob), from(ALICE, 'Alice', { do: 'no' }));
	assert.deepEqual(await seen(again), from(BOB, 'Bob', { do: 'stop' }));
	await watch(owner, ALICE, 'Alice', again);
	owner.socket.close();
	assert.deepEqual(await seen(again), from(BOSS, 'Boss', { do: 'stop' }));
});
