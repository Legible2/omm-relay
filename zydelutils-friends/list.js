// The list of players who may use the mod. The admin signs it with the chat key of their Minecraft account, which
// Mojang has signed in turn. So a relay that forgot the list, like a free one does after each sleep, can take it back
// from any friend, and still nobody but the admin can change it.
// The admin whose name the relay knows is the owner. The owner can make others admins, in a list that only the owner can sign.
// They can sign the list of players as well.
const crypto = require('node:crypto');

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const NAME = /^[^\s\p{C}§]{1,32}$/u;
const MAX_PLAYERS = 1000;

// What the admin can choose for each player. The first one counts for whoever is not whitelisted if the admin chose nothing.
// "real" is what whitelisted players have: they get this part from the others, and the others get theirs.
// Whitelisted players have "real" for everything but the games and the leaderboard then. What the admin chose for them is
// in "guests" as well, so the copies of the list that older versions of the mod keep have it too.
const PARTS = {
	friends: ['off', 'real', 'fake'],
	chat: ['off', 'real', 'fake'],
	pings: ['off', 'real', 'fake'],
	inventories: ['off', 'real', 'fake'],
	chests: ['off', 'real', 'fake'],
	kills: ['off', 'real', 'fake'],
	log: ['off', 'real', 'fake'],
	map: ['off', 'real', 'fake'],
	emotes: ['off', 'real'],
	rally: ['real', 'off'],
	games: ['off', 'real', 'fake'],
	leaderboard: ['off', 'real'],
};
const MAX_CLOCK_DIFFERENCE_MS = 24 * 60 * 60 * 1000;

/** Returns only the parts of a list that belong there, or null if it is not one. */
function readList(list) {
	if (list === null || typeof list !== 'object' || !Array.isArray(list.players) || list.players.length > MAX_PLAYERS) return null;
	// The newest list counts, so one from the far future would stay forever.
	if (!Number.isSafeInteger(list.version) || list.version <= 0 || list.version > Date.now() + MAX_CLOCK_DIFFERENCE_MS) return null;
	if (!list.players.every((player) => UUID.test(player?.id) && typeof player.name === 'string' && NAME.test(player.name))) return null;
	const players = list.players.map(({ id, name }) => ({ id, name }));
	const guests = readGuests(list.guests ?? []);
	if (guests === null) return null;
	return { version: list.version, players, guests, ...readSignature(list) };
}

/** Returns only the parts of a list of further admins that belong there, or null if it is not one or nobody signed it. */
function readAdmins(admins) {
	const read = readList({ ...admins, guests: [] });
	if (read?.signature === undefined) return null;
	const { guests, ...rest } = read;
	return rest;
}

function readSignature({ admin, key, keyExpiresAt, keySignature, signature }) {
	const isWhole = UUID.test(admin) && Number.isSafeInteger(keyExpiresAt) && [key, keySignature, signature].every((value) => typeof value === 'string');
	return isWhole ? { admin, key, keyExpiresAt, keySignature, signature } : {};
}

/** Players for whom the admin chose something. */
function readGuests(guests) {
	if (!Array.isArray(guests) || guests.length > MAX_PLAYERS) return null;
	const isChoice = ([part, choice]) => Object.hasOwn(PARTS, part) && PARTS[part].includes(choice);
	const isGuest = (guest) => UUID.test(guest?.id) && typeof guest.name === 'string' && NAME.test(guest.name)
		&& guest.choices !== null && typeof guest.choices === 'object' && Object.entries(guest.choices).every(isChoice);
	return guests.every(isGuest) ? guests.map(({ id, name, choices }) => ({ id, name, choices: { ...choices } })) : null;
}

/** What the admin signs. The mod puts together the same text. */
function signedText({ version, players, guests }) {
	const choicesOf = (guest) => Object.keys(guest.choices).sort().map((part) => ` ${part}=${guest.choices[part]}`).join('');
	return ['zydelutils-list', version, ...players.map(({ id, name }) => `${id} ${name}`),
		...guests.map((guest) => `guest ${guest.id} ${guest.name}${choicesOf(guest)}`)].join('\n');
}

/** The same for a list of further admins. */
function signedAdminsText({ version, players }) {
	return ['zydelutils-admins', version, ...players.map(({ id, name }) => `${id} ${name}`)].join('\n');
}

/** Whether the account that a list names as its admin really signed this text for it. Throws if Mojang can't be asked. */
async function isSigned(list, text, mojang) {
	if (list.signature === undefined || list.version > list.keyExpiresAt) return false;
	const certificateKeys = await mojang.certificateKeys();
	try {
		const owner = Buffer.alloc(24);
		owner.write(list.admin.replaceAll('-', ''), 'hex');
		owner.writeBigInt64BE(BigInt(list.keyExpiresAt), 16);
		const key = Buffer.from(list.key, 'base64');
		const certified = certificateKeys.some((mojangKey) => crypto.verify('sha1', Buffer.concat([owner, key]), mojangKey, Buffer.from(list.keySignature, 'base64')));
		return certified && crypto.verify('sha256', Buffer.from(text), { key, format: 'der', type: 'spki' }, Buffer.from(list.signature, 'base64'));
	} catch {
		return false; // not a key at all
	}
}

module.exports = { PARTS, readList, readAdmins, signedText, signedAdminsText, isSigned };
