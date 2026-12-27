'use strict';
/**
 * Relay for the ZydelUtils mod. Runs on its own; it shares nothing with the omm-relay in the parent folder.
 *
 * Text messages are JSON objects with a "type". Media are binary: kind (1 byte: 1 voice, 2 video),
 * member id (int32), sequence (int32), payload. The relay overwrites the member id with the real sender.
 *
 * Environment:
 *   PORT                  set by Render
 *   ZYDELUTILS_ADMIN_KEY  at least 16 characters; without it, admin commands are off
 *   ZYDELUTILS_MIN_BUILD  oldest client build allowed in (default 1)
 *
 * Party codes, passwords, names and messages are never logged.
 */
const http = require('http');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');

const PROTOCOL = 1;
const PATH = '/zydelutils';
const VOICE = 1;
const VIDEO = 2;
const HEADER = 9;
const MAX_VOICE = 1275;
const MAX_VIDEO = 128 * 1024;
const MAX_TEXT = 4096;
const MAX_CHAT = 256;
const MAX_PARTY = 32;
const MAX_CONNECTIONS = 500;
const PING_COOLDOWN_MS = 1000;
const HEARTBEAT_MS = 25_000;
const JOIN_DEADLINE_MS = 60_000;
const MIN_ADMIN_KEY = 16;
const CODE = /^[A-HJ-NP-Z2-9]{3,16}$/;
const VOICE_STATES = new Set(['live', 'idle', 'muted', 'disabled']);

const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
const finite = (...numbers) => numbers.every((n) => typeof n === 'number' && Number.isFinite(n));
const digest = (value) => crypto.createHash('sha256').update(value, 'utf8').digest();
const same = (a, b) => crypto.timingSafeEqual(digest(a), digest(b));

/** Same rules as the mod: no color codes, ASCII letters and digits only. */
const cleanName = (raw) => text(raw, 200).replace(/\u00a7./gs, '').replace(/[^0-9A-Za-z]/g, '').slice(0, 24);
const cleanText = (raw, max) => text(raw, max * 4).replace(/\u00a7./gs, '').replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim().slice(0, max);

/** Allows bursts, then a steady rate. */
class Bucket {
  constructor(perSecond, burst) {
    this.perSecond = perSecond;
    this.burst = burst;
    this.tokens = burst;
    this.at = Date.now();
  }

  take() {
    const now = Date.now();
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.at) / 1000) * this.perSecond);
    this.at = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

/** Counts wrong guesses per address, so codes, passwords and the admin key can't be tried endlessly. */
class Guesses {
  constructor(perMinute) {
    this.perMinute = perMinute;
    this.byAddress = new Map();
  }

  blocked(address) {
    return (this.byAddress.get(address) ?? 0) >= this.perMinute;
  }

  wrong(address) {
    this.byAddress.set(address, (this.byAddress.get(address) ?? 0) + 1);
  }

  reset() {
    this.byAddress.clear();
  }
}

/** Voice travels when nobody is a listener, or when the speaker or the hearer is one. */
const hears = (hearer, speaker, listeners) =>
  hearer !== speaker && (listeners.size === 0 || listeners.has(speaker.key) || listeners.has(hearer.key));

function createRelay({ adminKey = '', minBuild = 1 } = {}) {
  const adminOn = adminKey.length >= MIN_ADMIN_KEY;
  const rooms = new Map();
  const clients = new Set();
  const joinGuesses = new Guesses(10);
  const adminGuesses = new Guesses(5);
  let nextId = 1;
  const wss = new WebSocketServer({ noServer: true, maxPayload: HEADER + MAX_VIDEO, perMessageDeflate: false });

  class Client {
    constructor(ws, address) {
      this.ws = ws;
      this.address = address;
      this.greeted = false;
      this.alive = true;
      this.since = Date.now();
      this.room = null;
      this.watching = null;
      this.adminWatch = false;
      this.lastPing = 0;
      this.texts = new Bucket(20, 60);
      this.voices = new Bucket(60, 100);
      this.videos = new Bucket(12, 15);
      this.resetMember();
    }

    resetMember() {
      this.voice = 'disabled';
      this.sharing = false;
      this.lastHearing = '';
    }

    tell(type, fields = {}) {
      if (this.ws.readyState !== WebSocket.OPEN) return;
      if (this.ws.bufferedAmount > 1024 * 1024) this.ws.terminate(); // hopelessly behind
      else this.ws.send(JSON.stringify({ type, ...fields }));
    }

    /** Media is dropped, never queued up, when the receiver can't keep up. */
    media(data, maxBacklog) {
      if (this.ws.readyState === WebSocket.OPEN && this.ws.bufferedAmount <= maxBacklog) this.ws.send(data, { binary: true });
    }

    others() {
      return [...this.room.members.values()].filter((c) => c !== this);
    }

    toOthers(type, fields) {
      for (const c of this.others()) c.tell(type, fields);
    }

    info() {
      return { id: this.id, name: this.name, uuid: this.uuid, voice: this.voice, sharing: this.sharing };
    }

    canSpeak() {
      return this.voice === 'live' || this.voice === 'idle';
    }
  }

  // Parties

  function join(c, m) {
    if (c.room) leave(c);
    const code = text(m.code, 40).trim().toUpperCase();
    const password = text(m.password, 200);
    const name = cleanName(m.name);
    const key = name.toLowerCase();
    const identity = text(m.identity, 100) || crypto.randomUUID();
    const refuse = (reason, guess) => {
      if (guess) joinGuesses.wrong(c.address);
      c.tell('join_failed', { reason });
    };
    if (joinGuesses.blocked(c.address)) return refuse('Too many tries. Wait a minute, then try again.');
    if (!CODE.test(code)) return refuse("That code can't be used.");
    if (!name) return refuse("Your player name can't be used here.");

    let room = rooms.get(code);
    if (room) {
      if (m.create) return refuse('That code is already in use.', true);
      if (!same(room.password, password)) return refuse('No party with that code and password.', true);
      const twin = [...room.members.values()].find((o) => o.key === key);
      if (twin && !same(twin.identity, identity)) return refuse('Someone with your name is already in that party.');
      const listener = room.listeners.get(key);
      if (listener?.identity && !same(listener.identity, identity)) return refuse('That name belongs to one of the listeners.');
      if (twin) {
        // The same player again: an old connection that dropped, or a second game.
        twin.tell('replaced', { reason: 'You joined this party from somewhere else.' });
        leave(twin, true);
        twin.ws.close(4000, 'replaced');
      }
      if (room.members.size >= MAX_PARTY) return refuse('That party is full.');
    } else if (!m.create && !m.rejoin) {
      return refuse('No party with that code and password.', true);
    } else {
      room = { code, password, members: new Map(), listeners: new Map() };
      rooms.set(code, room);
    }

    c.resetMember();
    c.id = nextId++;
    c.name = name;
    c.key = key;
    c.identity = identity;
    c.uuid = /^[0-9a-fA-F-]{36}$/.test(m.uuid) ? m.uuid : '';
    const listener = room.listeners.get(key);
    if (listener) listener.identity = identity;
    const members = [...room.members.values()].map((o) => o.info());
    room.members.set(c.id, c);
    c.room = room;
    c.tell('joined', { code, self: c.id, members });
    c.toOthers('member_joined', { member: c.info() });
    updateHearing(room);
  }

  /** @param keepRoom true while the same player is being moved to a new connection */
  function leave(c, keepRoom = false) {
    const room = c.room;
    if (!room) return;
    stopWatching(c);
    stopViewersOf(c, `${c.name} left the party.`);
    room.members.delete(c.id);
    c.room = null;
    for (const o of room.members.values()) o.tell('member_left', { id: c.id });
    if (room.members.size === 0 && !keepRoom) rooms.delete(room.code);
    else updateHearing(room);
  }

  // Voice

  /** Tells each member who can hear them, but only when their own answer changed. */
  function updateHearing(room) {
    for (const me of room.members.values()) {
      const others = me.others().filter((o) => o.voice !== 'disabled');
      const hearing = {
        restricted: room.listeners.size > 0,
        listener: room.listeners.has(me.key),
        listeners: [...room.listeners.values()].map((l) => l.name),
        heardBy: me.canSpeak() ? others.filter((o) => hears(o, me, room.listeners)).map((o) => o.name) : [],
        hears: me.voice === 'disabled' ? [] : others.filter((o) => hears(me, o, room.listeners)).map((o) => o.name),
      };
      const packed = JSON.stringify(hearing);
      if (packed === me.lastHearing) continue;
      me.lastHearing = packed;
      me.tell('hearing', hearing);
    }
  }

  function listenersChanged(room) {
    for (const c of room.members.values()) {
      if (c.watching && !c.adminWatch && !room.listeners.has(c.key)) stopWatching(c, 'You are no longer on the listener list.');
    }
    updateHearing(room);
  }

  function media(c, data) {
    const kind = data[0];
    const size = data.length - HEADER;
    if (!c.room || size < 1) return;
    if (kind === VOICE) {
      if (size > MAX_VOICE || !c.canSpeak() || !c.voices.take()) return;
      data.writeInt32BE(c.id, 1);
      for (const o of c.others()) if (o.voice !== 'disabled' && hears(o, c, c.room.listeners)) o.media(data, 64 * 1024);
    } else if (kind === VIDEO) {
      if (!c.sharing || !c.videos.take()) return;
      data.writeInt32BE(c.id, 1);
      for (const o of c.others()) if (o.watching === c) o.media(data, 256 * 1024);
    }
  }

  // Screen sharing

  function watch(c, target, admin) {
    let refusal = null;
    if (!target || target === c) refusal = "That player isn't in your party.";
    else if (!target.sharing) refusal = `${target.name} isn't sharing their screen.`; // applies to admins too
    else if (!admin && !c.room.listeners.has(c.key)) refusal = 'Only players on the listener list can watch. Ask the relay admin.';
    if (refusal) return c.tell('watch_stopped', { target: target ? target.id : -1, reason: refusal });
    stopWatching(c);
    c.watching = target;
    c.adminWatch = admin;
    c.tell('watch_started', { target: target.id });
    tellViewers(target);
  }

  function stopWatching(c, reason) {
    const target = c.watching;
    if (!target) return;
    c.watching = null;
    c.adminWatch = false;
    if (reason) c.tell('watch_stopped', { target: target.id, reason });
    tellViewers(target);
  }

  function stopViewersOf(target, reason) {
    for (const c of target.room.members.values()) if (c.watching === target) stopWatching(c, reason);
  }

  function tellViewers(target) {
    if (!target.room) return;
    const viewers = [...target.room.members.values()].filter((c) => c.watching === target);
    target.tell('viewers', { viewers: viewers.map((c) => ({ name: c.name, admin: c.adminWatch })) });
  }

  // Admin

  function admin(c, m) {
    const result = (ok, message) => c.tell('admin_result', { ok, message });
    if (!adminOn) return result(false, 'This relay has no admin key set, so admin commands are off.');
    if (adminGuesses.blocked(c.address)) return result(false, 'Too many wrong admin keys. Wait a minute.');
    if (!same(adminKey, text(m.key, 500))) {
      adminGuesses.wrong(c.address);
      return result(false, "The relay didn't accept that admin key.");
    }
    const room = c.room;
    const key = cleanName(m.target).toLowerCase();
    const target = [...room.members.values()].find((o) => o.key === key);
    const shown = target ? target.name : cleanName(m.target);
    switch (m.action) {
      case 'listen':
        if (!key) return result(false, 'Name a player.');
        if (room.listeners.size >= MAX_PARTY && !room.listeners.has(key)) return result(false, 'The listener list is full.');
        room.listeners.set(key, { name: shown, identity: target ? target.identity : null });
        result(true, `${shown} is now a listener.`);
        return listenersChanged(room);
      case 'unlisten': {
        const removed = room.listeners.delete(key);
        result(removed, shown + (removed ? ' is no longer a listener.' : " wasn't a listener."));
        return listenersChanged(room);
      }
      case 'clear':
        room.listeners.clear();
        result(true, 'Listener list cleared. Everyone hears everyone.');
        return listenersChanged(room);
      case 'list':
        return result(true, room.listeners.size === 0 ? 'No listeners: everyone hears everyone.'
          : 'Listeners: ' + [...room.listeners.values()].map((l) => l.name).join(', '));
      case 'watch':
        return watch(c, target, true);
      case 'unwatch':
        if (!target) return result(false, "That player isn't in your party.");
        stopViewersOf(target, 'The relay admin stopped this share.');
        return result(true, `Nobody is watching ${target.name} now.`);
      default:
        return result(false, 'Unknown admin action.');
    }
  }

  // Messages

  function receive(c, m) {
    if (m.type === 'hello') {
      if (m.protocol !== PROTOCOL || !(m.build >= minBuild)) {
        c.tell('outdated', { minBuild, message: 'This version of ZydelUtils is too old for the relay. Please update the mod.' });
        return c.ws.close(4001, 'outdated');
      }
      c.greeted = true;
      return c.tell('welcome', { protocol: PROTOCOL });
    }
    if (!c.greeted) return;
    if (m.type === 'join') return join(c, m);
    if (!c.room) return;
    switch (m.type) {
      case 'leave':
        c.since = Date.now();
        return leave(c);
      case 'chat': {
        const line = cleanText(m.text, MAX_CHAT);
        if (line) c.toOthers('chat', { from: c.id, text: line });
        return;
      }
      case 'position':
        if (finite(m.x, m.y, m.z)) c.toOthers('position', { from: c.id, x: m.x, y: m.y, z: m.z, dimension: text(m.dimension, 100) });
        return;
      case 'ping': {
        const now = Date.now();
        if (!finite(m.x, m.y, m.z) || now - c.lastPing < PING_COOLDOWN_MS) return;
        c.lastPing = now;
        return c.toOthers('ping', { from: c.id, x: m.x, y: m.y, z: m.z, dimension: text(m.dimension, 100), color: text(m.color, 7) });
      }
      case 'voice':
        if (!VOICE_STATES.has(m.state)) return;
        c.voice = m.state;
        c.toOthers('voice', { from: c.id, state: c.voice });
        return updateHearing(c.room);
      case 'share':
        c.sharing = m.on === true;
        c.toOthers('share', { from: c.id, on: c.sharing });
        if (!c.sharing) stopViewersOf(c, `${c.name} turned screen sharing off.`);
        return;
      case 'watch':
        return watch(c, c.room.members.get(m.target), false);
      case 'unwatch':
        return stopWatching(c);
      case 'step_down':
        if (c.room.listeners.delete(c.key)) listenersChanged(c.room);
        return;
      case 'admin':
        return admin(c, m);
    }
  }

  wss.on('connection', (ws, req) => {
    // Behind Render this header holds the visitor's address; without it everyone counts as one address.
    const c = new Client(ws, String(req.headers['cf-connecting-ip'] ?? req.socket.remoteAddress));
    clients.add(c);
    ws.on('pong', () => { c.alive = true; });
    ws.on('error', () => {}); // "close" always follows
    ws.on('close', () => {
      clients.delete(c);
      leave(c);
    });
    ws.on('message', (data, isBinary) => {
      if (isBinary) return media(c, data);
      if (data.length > MAX_TEXT || !c.texts.take()) return;
      let message;
      try {
        message = JSON.parse(data.toString('utf8'));
      } catch {
        return;
      }
      if (message && typeof message === 'object') receive(c, message);
    });
  });

  const heartbeat = setInterval(() => {
    for (const c of clients) {
      if (!c.alive || (!c.room && Date.now() - c.since > JOIN_DEADLINE_MS)) {
        c.ws.terminate();
      } else {
        c.alive = false;
        c.ws.ping();
      }
    }
  }, HEARTBEAT_MS);
  const forgive = setInterval(() => {
    joinGuesses.reset();
    adminGuesses.reset();
  }, 60_000);
  heartbeat.unref();
  forgive.unref();

  return {
    rooms,
    adminOn,
    handleUpgrade(req, socket, head) {
      const refuse = (status) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
      if (new URL(req.url, 'http://relay').pathname !== PATH) return refuse('404 Not Found');
      if (req.headers.origin) return refuse('403 Forbidden'); // only the mod connects, never a web page
      if (clients.size >= MAX_CONNECTIONS) return refuse('503 Service Unavailable');
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    },
    close() {
      clearInterval(heartbeat);
      clearInterval(forgive);
      for (const c of clients) c.ws.close(1001, 'relay restarting');
    },
  };
}

function createServer(options) {
  const relay = createRelay(options);
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('zydelutils-relay ok\n');
  });
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    try {
      relay.handleUpgrade(req, socket, head);
    } catch {
      socket.destroy();
    }
  });
  return { server, relay };
}

module.exports = { createServer };

if (require.main === module) {
  const { server, relay } = createServer({
    adminKey: process.env.ZYDELUTILS_ADMIN_KEY ?? '',
    minBuild: Number(process.env.ZYDELUTILS_MIN_BUILD) || 1,
  });
  server.listen(Number(process.env.PORT) || 8090, () => {
    console.log(`zydelutils-relay listening on ${server.address().port}; admin commands ${relay.adminOn
      ? 'on' : `off (set ZYDELUTILS_ADMIN_KEY to at least ${MIN_ADMIN_KEY} characters)`}`);
  });
  process.on('SIGTERM', () => {
    relay.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
