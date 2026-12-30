// ZydelUtils relay: passes messages between everyone who has the mod.
// The password is in config.json, the same file the mod is built with. That file must stay off public
// repositories, so a hosted relay uses password-hash.txt instead: it can check the password with it, but
// nobody can read the password from it. The admin's name is kept the same way, in admin-hash.txt.
// "npm run hash" makes both again after a change.
//
// Knowing the password is not enough. Each player also proves which Minecraft account they have. The admin and the
// players on the admin's list hear everything from each other, except for the games and the leaderboard, which the
// admin can switch on for each of them. Anyone else hears only what the admin chose for them, which is nothing but rallies if
// the admin chose nothing.
//
// The admin in admin-hash.txt is the owner. The owner can make others admins too. They can do the same, but only the owner
// can choose who is an admin, and nobody can do anything to the owner.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { WebSocketServer, WebSocket } = require('ws');
const { PARTS, readList, readAdmins, signedText, signedAdminsText, isSigned } = require('./list.js');

const REASON = /^[a-z]{1,12}$/;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const NAME = /^[^\s\p{C}§]{1,32}$/u;
const HASH = /^[0-9a-f]{64}$/;
const BUILD = /^[0-9a-f]{16}$/;
const MAX_STRANGERS = 1000;
const MAX_CHAT_LENGTH = 256;
const MAX_WATCH_WORDS = 60;
const MAX_PICTURE_BYTES = 300_000; // of a screen that an admin watches
const MAX_WAITING_BYTES = 600_000; // for an admin whose connection is slower than the pictures
const MAX_MESSAGE_BYTES = 1024 * 1024; // enough for an inventory full of shulker boxes
const MAX_COORDINATE = 30_000_000;
const RALLY_PAUSE_MS = 2000;
const MAX_COMMAND_LENGTH = 256;
const MAX_KEY_LENGTH = 4096;
// What the mod says about a command that the admin typed for this player.
const COMMAND_RESULTS = ['ran', 'off', 'late', 'away', 'clock', 'refused'];

// Which part of the mod the things belong to that the mods share with each other. Others are only for whitelisted players.
const SHARED = new Map(Object.entries({
	where: 'friends', logouts: 'friends', status: 'inventories', compare: 'chests', times: 'chests', wanted: 'chests', chests: 'chests',
	kills: 'kills', totals: 'kills', said: 'log', emote: 'emotes', rally: 'rally', drawing: 'pings', game: 'games',
}));
// The parts for which the mod has to know who else has them.
const LISTED = ['friends', 'pings', 'inventories', 'chests', 'kills', 'log', 'emotes'];
// The same, but told apart from the others, because versions before 1.10.0 can't read a list with these in it.
const LISTED_LATER = ['games', 'leaderboard'];
// What whitelisted players only get once the admin switched it on for them. They have everything else until the admin changes it.
const FOR_WHITELISTED = ['games', 'leaderboard'];

function startRelay({ passwordHash, adminHash, port, heartbeatMs = 15000, mojang = require('./mojang.js') }) {
	if (!matches(HASH, passwordHash)) {
		throw new Error('The password hash is missing or damaged. Run "npm run hash".');
	}
	if (!matches(HASH, adminHash)) {
		throw new Error('The admin hash is missing or damaged. Run "npm run hash".');
	}

	const accounts = new Map(); // open connection -> { id, name, build } of the Minecraft account that it proved to have, and which build of the mod it uses
	const strangers = new Map(); // account id -> { id, name, build, seenAt } of everyone who came without being on the list
	let list = null; // the newest list of allowed players, null until someone brings it
	let admins = null; // the newest list of admins besides the owner, null until someone brings it
	const members = new Map(); // open connection that says hello -> { uuid, name, viewing: the name of the friend whose inventory this one looks at }

	const server = http.createServer((request, response) => {
		response.end('ZydelUtils relay is running.\n');
	});
	const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });

	server.on('upgrade', (request, socket, head) => {
		socket.on('error', () => socket.destroy());
		if (!knowsPassword(request.headers.authorization, passwordHash)) {
			socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
			return;
		}
		sockets.handleUpgrade(request, socket, head, connected);
	});

	function connected(socket) {
		socket.alive = true;
		socket.on('pong', () => { socket.alive = true; });
		socket.on('error', () => socket.terminate());
		socket.on('close', () => {
			remember(socket);
			stopViewing(socket);
			stopShowing(socket, 'gone');
			if (accounts.delete(socket)) tellAdmin();
			leave(socket);
		});
		socket.on('message', (data, isBinary) => {
			if (isBinary) {
				showPicture(socket, data);
				return;
			}
			let message;
			try {
				message = JSON.parse(data);
			} catch {
				return;
			}
			if (message !== null && typeof message === 'object') receive(socket, message);
		});
		socket.challenge = crypto.randomBytes(20).toString('hex');
		// With the time the mod knows how far its clock is off, and so how long a command was on its way.
		send(socket, { type: 'challenge', challenge: socket.challenge, time: Date.now() });
	}

	function leave(socket) {
		const member = members.get(socket);
		if (!member) return;
		members.delete(socket);
		sendFriendLists();
		if (member.viewing) tellViewed(member.viewing);
	}

	// Admins who see someone's screen. That player's own mod tells them first, and only
	// after its yes do pictures go anywhere. It can also say no, because the player can switch this off.

	function sendView(to, account, message) {
		send(to, { type: 'screen', from: account.id, name: account.name, ...message });
	}

	/** The admin of this connection doesn't ask or watch anymore. */
	function stopViewing(socket) {
		for (const [other, target] of accounts) {
			if (socket.sees === other || socket.asks === target.id) sendView(other, accounts.get(socket), { do: 'stop' });
		}
		socket.sees = socket.asks = undefined;
	}

	/** Everyone who asked this player, or sees this screen, is told that it is over. */
	function stopShowing(socket, what, why, admin) {
		const account = accounts.get(socket);
		if (!account) return;
		const hasOther = [...accounts].some(([other, { id }]) => other !== socket && id === account.id);
		for (const [viewer, { id }] of accounts) {
			if (admin !== undefined && id !== admin) continue;
			if (viewer.sees !== socket && (viewer.asks !== account.id || what === 'gone' && hasOther)) continue;
			viewer.sees = viewer.asks = undefined;
			sendView(viewer, account, { do: what, why });
		}
	}

	function receiveView(socket, account, message) {
		if (!matches(UUID, message.id)) return;
		const why = matches(REASON, message.why) ? message.why : undefined;
		if (message.do === 'ask') {
			if (!isAdmin(account)) return;
			stopViewing(socket);
			const targets = [...accounts].filter(([, target]) => target.id === message.id && isAbove(account, target));
			if (targets.length === 0) sendView(socket, { id: message.id }, { do: 'gone' });
			else socket.asks = message.id;
			// The admin's own words go on the sign, below the line that says who is watching.
			const text = typeof message.text === 'string' && message.text.replace(/[\p{Cc}§]/gu, '').slice(0, MAX_WATCH_WORDS) || undefined;
			for (const [other] of targets) sendView(other, account, { do: 'ask', text });
		} else if (message.do === 'stop') {
			stopViewing(socket);
		} else if (message.do === 'yes') {
			for (const [viewer, { id }] of accounts) {
				if (id !== message.id || viewer.asks !== account.id) continue;
				viewer.asks = undefined;
				viewer.sees = socket;
				sendView(viewer, account, { do: 'yes' });
			}
		} else if (message.do === 'no') {
			stopShowing(socket, 'no', why, message.id);
		} else if (message.do === 'hidden') {
			for (const viewer of accounts.keys()) {
				if (viewer.sees === socket) sendView(viewer, account, { do: 'hidden', why });
			}
		}
	}

	function showPicture(socket, jpg) {
		if (jpg.length > MAX_PICTURE_BYTES) return;
		for (const [viewer, admin] of accounts) {
			if (viewer.sees !== socket) continue;
			if (!isAbove(admin, accounts.get(socket))) {
				stopViewing(viewer); // not an admin anymore
				sendView(viewer, accounts.get(socket), { do: 'no' });
			} else if (viewer.readyState === WebSocket.OPEN && viewer.bufferedAmount < MAX_WAITING_BYTES) {
				viewer.send(jpg, { binary: true });
			}
		}
	}

	// Who may use the mod

	async function login(socket, message) {
		const { challenge } = socket;
		if (!challenge || !matches(NAME, message.name)) return;
		socket.challenge = undefined;
		let account;
		try {
			account = await mojang.hasJoined(message.name, serverId(challenge));
			if (account && message.list) await offerList(message.list, account);
		} catch {
			send(socket, { type: 'loginFailed', reason: "Minecraft's account servers can't be reached" });
			return;
		}
		if (!account) {
			send(socket, { type: 'loginFailed', reason: "Minecraft's account servers don't know this login" });
			return;
		}
		if (socket.readyState !== WebSocket.OPEN) return;
		socket.broughtList = Boolean(message.list);
		accounts.set(socket, { ...account, build: matches(BUILD, message.build) ? message.build : undefined });
		remember(socket);
		if (!isAdmin(account)) tellAccess(socket);
		tellAdmin();
	}

	/** The base is the version that an admin changed, if this is a change. So two of them can't undo what the other did. Returns whether the list counts now. */
	async function offerList(offered, account, base) {
		const newAdmins = await offerAdmins(readAdmins(offered?.admins), account);
		const read = readList(offered);
		const isNewer = () => read !== null && (list === null || read.version > list.version && (base === undefined || base === list.version));
		const isNew = isNewer() && (isOwner(account) || await isFromAdmin(read, signedText(read), isAdminId)) && isNewer(); // another one may have come in the meantime
		if (isNew) list = read;
		if (isNew || newAdmins) listChanged();
		return isNew;
	}

	/** Returns whether they count now. */
	async function offerAdmins(offered, account) {
		const isNewer = () => offered !== null && (admins === null || offered.version > admins.version);
		if (!isNewer() || !isOwner(account) && !(await isFromAdmin(offered, signedAdminsText(offered), isOwnerId)) || !isNewer()) return false;
		admins = offered;
		// What someone signed who isn't an admin any more doesn't count, so the last one from an admin can come back.
		if (list?.admin !== undefined && !(await isAdminId(list.admin))) list = null;
		return true;
	}

	async function isFromAdmin(signed, text, isRight) {
		return await isSigned(signed, text, mojang) && isRight(signed.admin);
	}

	function listChanged() {
		for (const socket of accounts.keys()) tellAccess(socket);
		const viewed = new Set([...members.values()].flatMap(({ viewing }) => viewing ?? []));
		for (const [socket, member] of members) {
			if (!has(socket, 'inventories')) member.viewing = undefined;
		}
		sendFriendLists();
		viewed.forEach(tellViewed);
	}

	function isOwner(account) {
		return hash(account.name.toLowerCase()) === adminHash;
	}

	async function isOwnerId(id) {
		const name = await mojang.nameOf(id);
		return name !== null && isOwner({ name });
	}

	/** The owner or another admin. */
	function isAdmin(account) {
		return isOwner(account) || admins !== null && admins.players.some((player) => player.id === account.id);
	}

	async function isAdminId(id) {
		return isAdmin({ id, name: '' }) || isOwnerId(id);
	}

	/** Whether this account may do something to the other one, like a jump scare. The owner may to all, and other admins to whoever is not an admin. */
	function isAbove(account, other) {
		return isOwner(account) ? !isOwner(other) : isAdmin(account) && !isAdmin(other);
	}

	function isAllowed(socket) {
		const account = accounts.get(socket);
		return account !== undefined && (isAdmin(account) || list !== null && list.players.some((player) => player.id === account.id));
	}

	/** What someone gets of one part of the mod: 'real', 'fake' or 'off'. The mod makes up what is fake by itself. */
	function choice(socket, part) {
		const account = accounts.get(socket);
		if (isAdmin(account)) return 'real';
		const chosen = list?.guests.find((guest) => guest.id === account.id)?.choices ?? {};
		return chosen[part] ?? (isAllowed(socket) && !FOR_WHITELISTED.includes(part) ? 'real' : PARTS[part][0]);
	}

	function has(socket, part) {
		return choice(socket, part) === 'real';
	}

	/**
	 * Whoever is on the list has a copy and brings it along. So while there is no list, only someone whose copy can't be
	 * checked may be on it. They are told null, so their mod stays as it was. Everyone else is a stranger like always.
	 */
	function mayBeAllowed(socket) {
		return list === null && socket.broughtList && !isAllowed(socket);
	}

	/** Refused is the version of a change by this admin that came too late. */
	function tellAccess(socket, refused) {
		const account = accounts.get(socket);
		if (!account) return;
		const allowed = mayBeAllowed(socket) ? null : isAllowed(socket);
		const access = { type: 'access', allowed, admin: isAdmin(account), owner: isOwner(account), refused };
		if (allowed && list) access.list = { ...list, admins: admins ?? undefined };
		if (allowed !== null) access.choices = Object.fromEntries(Object.keys(PARTS).map((part) => [part, choice(socket, part)]));
		if (access.admin) {
			access.waiting = waiting();
			access.online = [...new Set([...accounts.values()].map(({ id }) => id))];
		}
		send(socket, access);
	}

	function remember(socket) {
		const account = accounts.get(socket);
		if (!account || isAllowed(socket)) return;
		strangers.delete(account.id); // so the one who hasn't been here for the longest time comes first
		strangers.set(account.id, { ...account, seenAt: Date.now() });
		if (strangers.size > MAX_STRANGERS) strangers.delete(strangers.keys().next().value);
	}

	/** Players with the mod who are not on the list, for the admin. Those who left stay until the relay restarts. */
	function waiting() {
		for (const socket of accounts.keys()) remember(socket);
		const online = new Set([...accounts.values()].map((account) => account.id));
		return [...strangers.values()].filter((stranger) => !isAdmin(stranger) && !list?.players.some((player) => player.id === stranger.id))
			.map((stranger) => ({ ...stranger, online: online.has(stranger.id) }));
	}

	function tellAdmin() {
		for (const [socket, account] of accounts) {
			if (isAdmin(account)) tellAccess(socket);
		}
	}

	function receive(socket, message) {
		if (message.type === 'login') {
			login(socket, message);
			return;
		}
		const account = accounts.get(socket);
		if (message.type === 'hello') {
			if (!account) {
				tellOldVersion(socket);
			} else if (mayBeAllowed(socket)) {
				tellAccess(socket); // so they notice that the connection still works
			} else if (matches(UUID, message.uuid)) {
				// The server someone plays on may know them by another UUID, but the name is the one of their account.
				const before = members.get(socket);
				members.set(socket, { ...before, uuid: message.uuid, name: account.name });
				sendFriendLists();
				if (!before && isViewed(account.name)) tellViewed(account.name);
			}
			return;
		}
		if (message.type === 'scare') {
			// Only an admin can send one, whitelisted or not.
			if (!account || !isAdmin(account)) return;
			for (const [other, target] of accounts) {
				if (target.id !== message.id || !isAbove(account, target)) continue;
				other.scare = account.id;
				send(other, { type: 'scare' });
			}
			return;
		}
		if (message.type === 'screen') {
			if (account) receiveView(socket, account, message);
			return;
		}
		if (message.type === 'scared') {
			if (!account || !socket.scare) return;
			answer(socket.scare, { type: 'scared', name: account.name });
			socket.scare = undefined; // one answer for each
			return;
		}
		if (message.type === 'command') {
			// An admin typed a command for a friend. The friend's mod checks the signature, so not even a relay could make one up.
			if (!account || !isAdmin(account)) return;
			const command = readCommand(message);
			if (command === null) return;
			const friends = [...accounts].filter(([other, { name }]) => name === command.to && isAbove(account, accounts.get(other)) && isAllowed(other));
			for (const [other] of friends) {
				other.commands = (other.commands ?? new Map()).set(command.id, account.id);
				send(other, { type: 'command', ...command, time: Date.now() });
			}
			if (friends.length === 0) send(socket, { type: 'ran', id: command.id, name: command.to, result: 'gone' });
			return;
		}
		if (message.type === 'ran') {
			if (!account || !COMMAND_RESULTS.includes(message.result) || !socket.commands?.has(message.id)) return;
			answer(socket.commands.get(message.id), { type: 'ran', id: message.id, name: account.name, result: message.result });
			socket.commands.delete(message.id); // one answer for each
			return;
		}
		if (message.type === 'list') {
			if (!account || !isAdmin(account)) return;
			offerList(message.list, account, message.base).catch(() => false) // Mojang can't be asked
				.then((counts) => tellAccess(socket, counts ? undefined : message.list?.version));
			return;
		}

		const sender = members.get(socket);
		if (!sender) return;

		if (message.type === 'chat') {
			if (typeof message.text !== 'string' || !has(socket, 'chat')) return;
			const text = message.text.replace(/[\p{Cc}§]/gu, '').slice(0, MAX_CHAT_LENGTH);
			if (text === '') return;
			const chat = { type: 'chat', name: sender.name, text };
			for (const other of members.keys()) {
				// The sender gets its own id back, which is how it knows the message went out.
				if (has(other, 'chat')) send(other, other === socket ? { ...chat, id: message.id } : chat);
			}
		} else if (message.type === 'ping') {
			const { dimension, x, y, z, color } = message;
			if (!has(socket, 'pings') || !isShortText(dimension)) return;
			if (![x, y, z].every(Number.isFinite) || !isColor(color)) return;
			const ping = { type: 'ping', uuid: sender.uuid, name: sender.name, dimension, x, y, z, color };
			for (const other of members.keys()) {
				if (has(other, 'pings')) send(other, ping);
			}
		} else if (message.type === 'view') {
			if (!has(socket, 'inventories')) return;
			const before = sender.viewing;
			sender.viewing = matches(NAME, message.name) ? message.name : undefined;
			if (before && before !== sender.viewing) tellViewed(before);
			if (sender.viewing) tellViewed(sender.viewing);
		} else if (message.type === 'inventory') {
			// The changed slots, or null while the sender is not in a world.
			const { slots, held } = message;
			if (typeof slots !== 'object' || Array.isArray(slots) || !has(socket, 'inventories')) return;
			if (slots !== null && !(Number.isInteger(held) && held >= 0 && held <= 8)) return;
			for (const [other, member] of members) {
				if (member.viewing === sender.name) send(other, { type: 'inventory', name: sender.name, slots, held });
			}
		} else if (message.type === 'share') {
			// Anything the mods tell each other that the relay doesn't need to understand, like what is in chests.
			const { to } = message;
			let { data } = message;
			if (data === null || typeof data !== 'object') return;
			if (data.kind === 'rally') {
				// This one can come from anybody, so nothing gets through that the mod of the others couldn't handle.
				data = readRally(data.rally);
				if (data === null || Date.now() - (sender.ralliedAt ?? 0) < RALLY_PAUSE_MS) return;
				sender.ralliedAt = Date.now();
			}
			const part = SHARED.get(data.kind);
			const shares = (someone) => part === undefined ? isAllowed(someone) : has(someone, part);
			if (!shares(socket)) return;
			// The numbers of the leaderboard go to whoever may see it. The admin also gives everyone their own ones back.
			const mayGet = data.kind !== 'totals' ? shares
				: (other) => has(other, 'leaderboard') || to !== undefined && isAdmin(accounts.get(socket)) && shares(other);
			for (const [other, member] of members) {
				if (other !== socket && (to === undefined || member.name === to) && mayGet(other)) send(other, { type: 'share', from: sender.name, data });
			}
		}
	}

	/** Tells the admin who did something to someone what became of it. */
	function answer(admin, message) {
		for (const [other, { id }] of accounts) {
			if (id === admin) send(other, message);
		}
	}

	/** Up to version 1.4.0 the mod says hello without a login. An empty list of friends keeps it from connecting again and again. */
	function tellOldVersion(socket) {
		if (!socket.challenge) return; // the login is still being checked
		if (!socket.toldOldVersion) {
			socket.toldOldVersion = true;
			send(socket, { type: 'chat', name: 'ZydelUtils', text: 'This version is too old to reach your friends. Get the new jar.' });
		}
		send(socket, { type: 'friends', uuids: [], names: [] });
	}

	function isViewed(name) {
		return [...members.values()].some((member) => member.viewing === name);
	}

	// A friend sends their inventory only while someone looks at it. Each "on" makes them send all of it again,
	// so someone who just started looking gets everything and not only the next change.
	function tellViewed(name) {
		for (const [socket, member] of members) {
			if (member.name === name) send(socket, { type: 'viewed', on: has(socket, 'inventories') && isViewed(name) });
		}
	}

	/** Tells everyone who else is there, and which parts of the mod they have in common. Someone with nothing in common isn't mentioned. */
	function sendFriendLists() {
		const partsOf = new Map([...members.keys()].map((socket) => [socket, [...LISTED, ...LISTED_LATER].filter((part) => has(socket, part))]));
		for (const [socket, mine] of partsOf) {
			const friends = [];
			for (const [other, { uuid, name }] of members) {
				const common = partsOf.get(other).filter((part) => mine.includes(part));
				const [parts, also] = [LISTED, LISTED_LATER].map((listed) => common.filter((part) => listed.includes(part)));
				if (other !== socket && common.length > 0) friends.push({ uuid, name, parts, also });
			}
			send(socket, { type: 'friends', friends });
		}
	}

	// Drops connections that died without closing, so friends don't stay listed after a crash.
	const heartbeat = setInterval(() => {
		for (const socket of sockets.clients) {
			if (!socket.alive) {
				socket.terminate();
				continue;
			}
			socket.alive = false;
			socket.ping();
		}
	}, heartbeatMs);

	server.on('close', () => clearInterval(heartbeat));
	server.listen(port);
	return {
		server,
		stop() {
			for (const socket of sockets.clients) socket.terminate();
			server.close();
		},
	};
}

function send(socket, message) {
	if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function matches(pattern, value) {
	return typeof value === 'string' && pattern.test(value);
}

function isShortText(value) {
	return typeof value === 'string' && value.length <= 256;
}

function isColor(value) {
	return Number.isInteger(value) && value >= 0 && value <= 0xffffff;
}

/** Returns only what belongs to a rally, or null if it is not one. */
function readRally(rally) {
	const { server, world, dimension, x, y, z, color } = rally ?? {};
	if (![world, dimension].every(isShortText) || server !== undefined && !isShortText(server)) return null;
	if (![x, y, z].every((value) => Number.isInteger(value) && Math.abs(value) <= MAX_COORDINATE) || !isColor(color)) return null;
	return { kind: 'rally', rally: { server, world, dimension, x, y, z, color } };
}

/** Returns only what belongs to a command, or null if it is not one. */
function readCommand({ id, to, text, admin, key, keyExpiresAt, keySignature, signature }) {
	if (![id, keyExpiresAt].every(Number.isSafeInteger) || !matches(NAME, to) || !matches(UUID, admin)) return null;
	if (!matches(/^\/[^\p{Cc}§]+$/u, text) || text.length > MAX_COMMAND_LENGTH) return null;
	if (![key, keySignature, signature].every((value) => typeof value === 'string' && value.length <= MAX_KEY_LENGTH)) return null;
	return { id, to, text, admin, key, keyExpiresAt, keySignature, signature };
}

function hash(text) {
	return crypto.createHash('sha256').update(text).digest('hex');
}

function hashPassword(password) {
	if (typeof password !== 'string' || password === '') throw new Error('Set a password in config.json first.');
	return hash(password);
}

function hashAdmin(name) {
	if (!matches(NAME, name)) throw new Error('Set the Minecraft name of the admin in config.json first.');
	return hash(name.toLowerCase());
}

/** What a player proves their account for. The mod makes the same from the challenge, so a relay can't pick one that lets it join a server as them. */
function serverId(challenge) {
	return crypto.createHash('sha1').update('zydelutils ' + challenge).digest('hex');
}

function knowsPassword(authorization, passwordHash) {
	const password = Buffer.from((authorization ?? '').replace(/^Bearer /, ''), 'base64').toString();
	return password !== '' && crypto.timingSafeEqual(Buffer.from(hashPassword(password)), Buffer.from(passwordHash));
}

module.exports = { startRelay, hashPassword, hashAdmin, serverId };

if (require.main === module) {
	const file = path.join(__dirname, 'config.json');
	const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
	const readHash = (name) => fs.readFileSync(path.join(__dirname, name), 'utf8').trim();
	const passwordHash = config ? hashPassword(config.password) : readHash('password-hash.txt');
	const adminHash = config ? hashAdmin(config.admin) : readHash('admin-hash.txt');
	const port = Number(process.env.PORT ?? 8080);
	const { server } = startRelay({ passwordHash, adminHash, port });
	server.on('listening', () => console.log(`ZydelUtils relay is running on port ${port}.`));
}
