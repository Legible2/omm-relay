// ZydelUtils relay: passes messages between everyone who has the mod.
// The password is in config.json, the same file the mod is built with. That file must stay off public
// repositories, so a hosted relay uses password-hash.txt instead: it can check the password with it, but
// nobody can read the password from it. "npm run hash" makes it again after a password change.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { WebSocketServer, WebSocket } = require('ws');

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const NAME = /^[^\s\p{C}§]{1,32}$/u;
const HASH = /^[0-9a-f]{64}$/;
const MAX_CHAT_LENGTH = 256;

function startRelay({ passwordHash, port, heartbeatMs = 15000 }) {
	if (!matches(HASH, passwordHash)) {
		throw new Error('The password hash is missing or damaged. Run "npm run hash".');
	}

	const friends = new Map(); // open connection -> { uuid, name }

	const server = http.createServer((request, response) => {
		response.end('ZydelUtils relay is running.\n');
	});
	const sockets = new WebSocketServer({ noServer: true, maxPayload: 4096 });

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
			if (friends.delete(socket)) sendFriendLists();
		});
		socket.on('message', (data) => {
			let message;
			try {
				message = JSON.parse(data);
			} catch {
				return;
			}
			if (message !== null && typeof message === 'object') receive(socket, message);
		});
	}

	function receive(socket, message) {
		if (message.type === 'hello') {
			if (!matches(UUID, message.uuid) || !matches(NAME, message.name)) return;
			friends.set(socket, { uuid: message.uuid, name: message.name });
			sendFriendLists();
			return;
		}

		const sender = friends.get(socket);
		if (!sender) return;

		if (message.type === 'chat') {
			if (typeof message.text !== 'string') return;
			const text = message.text.replace(/[\p{Cc}§]/gu, '').slice(0, MAX_CHAT_LENGTH);
			if (text === '') return;
			const chat = { type: 'chat', name: sender.name, text };
			for (const friend of friends.keys()) {
				// The sender gets its own id back, which is how it knows the message went out.
				send(friend, friend === socket ? { ...chat, id: message.id } : chat);
			}
		} else if (message.type === 'ping') {
			const { dimension, x, y, z, color } = message;
			if (typeof dimension !== 'string' || dimension.length > 256) return;
			if (![x, y, z].every(Number.isFinite)) return;
			if (!Number.isInteger(color) || color < 0 || color > 0xffffff) return;
			const ping = { type: 'ping', uuid: sender.uuid, name: sender.name, dimension, x, y, z, color };
			for (const friend of friends.keys()) send(friend, ping);
		}
	}

	function sendFriendLists() {
		for (const socket of friends.keys()) {
			const others = [...friends].filter(([other]) => other !== socket).map(([, friend]) => friend.uuid);
			send(socket, { type: 'friends', uuids: others });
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

function hashPassword(password) {
	if (typeof password !== 'string' || password === '') throw new Error('Set a password in config.json first.');
	return crypto.createHash('sha256').update(password).digest('hex');
}

function knowsPassword(authorization, passwordHash) {
	const password = Buffer.from((authorization ?? '').replace(/^Bearer /, ''), 'base64').toString();
	return password !== '' && crypto.timingSafeEqual(Buffer.from(hashPassword(password)), Buffer.from(passwordHash));
}

module.exports = { startRelay, hashPassword };

if (require.main === module) {
	const config = path.join(__dirname, 'config.json');
	const passwordHash = fs.existsSync(config)
		? hashPassword(JSON.parse(fs.readFileSync(config, 'utf8')).password)
		: fs.readFileSync(path.join(__dirname, 'password-hash.txt'), 'utf8').trim();
	const port = Number(process.env.PORT ?? 8080);
	const { server } = startRelay({ passwordHash, port });
	server.on('listening', () => console.log(`ZydelUtils relay is running on port ${port}.`));
}
