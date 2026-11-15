/**

 * Minimal party relay for the Fabric client.

 *

 * - First message from each socket must be:

 *   {"type":"join","partyCode":"...","playerName":"...","password":"<optional>"}

 * - First client to join a partyCode sets its password:

 *     empty/missing password => party has no password (only empty passwords may join later)

 *     non-empty password      => matching password required for all later joins

 * - Then clients may send:

 *   - {"type":"position",...} (relay adds playerName)

 *   - {"type":"chat","text":"..."}
 *
 *   - {"type":"ping","x":...,"y":...,"z":...,"dim":"O|N|E"}
 *
 *   - {"type":"formation","action":"...",...} (Legible Lift formation flying; relay adds playerName,
 *     forwards the rest unchanged to the same party)

 */

const http = require("http");

const WebSocket = require("ws");



/** @type {Map<import('ws'), { partyCode: string, playerName: string }>} */

const clients = new Map();



/** Party code -> exact password string, or null if the party has no password. */

/** @type {Map<string, string | null>} */

const partySecrets = new Map();



const server = http.createServer((_req, res) => {

  res.writeHead(200, { "Content-Type": "text/plain" });

  res.end("omm-relay ok\n");

});



const wss = new WebSocket.Server({ server });



function prunePartySecret(partyCode) {

  if (!partyCode) return;

  for (const [, inf] of clients) {

    if (inf.partyCode === partyCode) return;

  }

  partySecrets.delete(partyCode);

}



/**

 * @param {string} partyCode

 * @param {string} passwordJoined empty string allowed

 */

function acceptJoinCredentials(partyCode, passwordJoined) {

  const existing = partySecrets.get(partyCode);

  if (existing === undefined) {

    partySecrets.set(partyCode, passwordJoined === "" ? null : passwordJoined);

    return { ok: true };

  }

  const required = existing === null ? "" : existing;

  if (required !== passwordJoined) {

    return { ok: false, reason: "BAD_PASSWORD" };

  }

  return { ok: true };

}



wss.on("connection", (ws) => {

  ws.on("message", (raw) => {

    let data;

    try {

      data = JSON.parse(raw.toString());

    } catch {

      return;

    }

    const type = data && data.type;



    if (type === "join") {

      const partyCode = String(data.partyCode ?? "").trim();

      const playerName = String(data.playerName ?? "").trim();

      const password = String(data.password != null ? data.password : "").slice(0, 240);

      if (!partyCode || !playerName) return;



      const check = acceptJoinCredentials(partyCode, password);

      if (!check.ok) {

        try {

          ws.send(

            JSON.stringify({

              type: "party_error",

              code: check.reason ?? "DENIED",

            })

          );

        } catch (_) {}

        try {

          ws.close(4002, check.reason ?? "denied");

        } catch (_) {}

        return;

      }



      clients.set(ws, { partyCode, playerName });

      return;

    }



    const info = clients.get(ws);

    if (!info) return;



    if (type === "position") {

      const out = JSON.stringify({

        type: "position",

        playerName: info.playerName,

        x: data.x,

        y: data.y,

        z: data.z,

        dim: data.dim != null ? String(data.dim) : "O",

        ...(data.ping ? { ping: true } : {}),

        ...(data.color != null ? { color: data.color } : {}),

      });

      broadcastToParty(info.partyCode, ws, out);

      return;

    }



    if (type === "chat") {

      const out = JSON.stringify({

        type: "chat",

        playerName: String(data.playerName ?? info.playerName),

        text: String(data.text ?? ""),

      });

      broadcastToParty(info.partyCode, ws, out);

      return;

    }



    if (type === "ping") {

      const out = JSON.stringify({

        type: "ping",

        playerName: info.playerName,

        x: data.x,

        y: data.y,

        z: data.z,

        dim: data.dim != null ? String(data.dim) : "O",

        ...(data.color != null ? { color: data.color } : {}),

      });

      broadcastToParty(info.partyCode, ws, out);

      return;

    }



    if (type === "formation") {

      // Legible Lift formation flying. Forwarded like chat, unchanged except that the relay sets

      // playerName (so nobody can speak for someone else). Only the mod reads the payload.

      const text = raw.toString();

      if (text.length > 4096) return;

      const action = String(data.action ?? "").slice(0, 32);

      if (!action) return;

      const out = JSON.stringify({ ...data, type: "formation", action, playerName: info.playerName });

      broadcastToParty(info.partyCode, ws, out);

      return;

    }

  });



  ws.on("close", () => {

    const info = clients.get(ws);

    clients.delete(ws);

    if (info) {

      prunePartySecret(info.partyCode);

    }

  });



  ws.on("error", () => {

    const info = clients.get(ws);

    clients.delete(ws);

    if (info) {

      prunePartySecret(info.partyCode);

    }

  });

});



/**

 * Send to every other connected client in the same party (not the sender).

 */

function broadcastToParty(partyCode, senderWs, message) {

  for (const [otherWs, info] of clients) {

    if (otherWs === senderWs) continue;

    if (info.partyCode !== partyCode) continue;

    if (otherWs.readyState === WebSocket.OPEN) {

      otherWs.send(message);

    }

  }

}



const port = Number(process.env.PORT) || 8080;

server.listen(port, () => {

  console.log(`omm-relay listening on ${port}`);

});
