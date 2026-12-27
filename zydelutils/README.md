# zydelutils-relay

WebSocket relay for the ZydelUtils mod: parties, chat, positions, pings, voice and screen sharing. It is separate from
the `omm-relay` in the parent folder and shares no code, port or parties with it.

## Deploy on Render

Create a **new** web service from this repository, so the existing `omm-relay` service stays as it is.

| Setting | Value |
| --- | --- |
| Root directory | `zydelutils` |
| Build command | `npm install` |
| Start command | `npm start` |
| `ZYDELUTILS_ADMIN_KEY` | A long random secret, at least 16 characters. Without it, admin commands are off |
| `ZYDELUTILS_MIN_BUILD` | Optional. Raise it to make older versions of the mod ask for an update |

Then, in the game, every player runs `.party relay wss://<your-service>.onrender.com`.

## Good to know

- Free Render services sleep after 15 minutes without traffic and take about a minute to wake. The mod says so while it waits.
- Render's included outbound traffic is shared by all services in a workspace. One person watching a Medium share for an
  hour uses roughly 0.4 GB. Voice uses far less.
- Parties and the listener list live in memory, so a restart clears them. The mod rejoins by itself, and mutes players
  whose voice would otherwise suddenly reach more people.
- Wrong codes, passwords and admin keys are limited per address, using the `CF-Connecting-IP` header. Only run this
  behind a proxy that sets that header itself, as Cloudflare does.
- Codes, passwords, names and messages are never logged.

## Test

`npm install`, then `npm test`.
