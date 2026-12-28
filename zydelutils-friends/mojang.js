// Asks Mojang who a player really is. These are the same questions a Minecraft server asks when someone joins.
const crypto = require('node:crypto');

const KEYS_LAST_MS = 24 * 60 * 60 * 1000;
const NAMES_LAST_MS = 10 * 60 * 1000;

let keys = [];
let keysUntil = 0;
const names = new Map(); // account id -> { answer, until }, because Mojang doesn't like the same question many times

async function ask(url) {
	const response = await fetch(url, { signal: AbortSignal.timeout(10000), headers: { 'User-Agent': 'ZydelUtils' } });
	if (response.status === 204 || response.status === 404) return null;
	if (!response.ok) throw new Error(`Mojang answered with error ${response.status}`);
	return response.json();
}

function withDashes(id) {
	return id.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

module.exports = {
	/** The account that just proved itself for this server ID, or null. */
	async hasJoined(name, serverId) {
		const account = await ask(`https://sessionserver.mojang.com/session/minecraft/hasJoined?username=${encodeURIComponent(name)}&serverId=${serverId}`);
		return account && { id: withDashes(account.id), name: account.name };
	},

	/** The name of an account now, or null. */
	nameOf(id) {
		const known = names.get(id);
		if (known && Date.now() < known.until) return known.answer;
		const answer = ask(`https://sessionserver.mojang.com/session/minecraft/profile/${id.replaceAll('-', '')}`).then((account) => account?.name ?? null);
		names.set(id, { answer, until: Date.now() + NAMES_LAST_MS });
		answer.catch(() => names.delete(id));
		return answer;
	},

	/** The keys Mojang signs the chat key of each player with. */
	async certificateKeys() {
		if (Date.now() >= keysUntil) {
			const { playerCertificateKeys } = await ask('https://api.minecraftservices.com/publickeys');
			keys = playerCertificateKeys.map(({ publicKey }) => crypto.createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' }));
			keysUntil = Date.now() + KEYS_LAST_MS;
		}
		return keys;
	},
};
