# THE REVOLUTION – Rise or Fall · Online

The public, multiplayer version of the game. One small Node.js server serves the game, keeps player
profiles and runs the online lobby, so anyone with the address can play: create a profile, start a public
or private revolution, see live revolutions (with their wave and difficulty) and join them, and climb the
best-players list.

## What's in this folder

| File | What it is |
| --- | --- |
| `server.js` | The game server. No packages to install: it serves the game and runs the lobby, rooms, relay and leaderboard over WebSocket at `/ws`. |
| `public/index.html` | The game, with online play added (menu → **Play online**). It also still plays solo. |
| `package.json` | Lets hosts run it with `npm start`. |
| `Dockerfile` | For hosts that run containers (Fly.io, any Docker host). |
| `data/` | Created automatically. Keep it on persistent storage. `accounts.json` holds profiles (usernames, bios, password hashes, sign-in sessions), `users/<id>.json` holds each player's records and saved games, `scores.json` holds the best-players list. |

## Try it on your own computer (2 minutes)

1. Install Node.js 18 or newer from nodejs.org (22 is what it was tested on).
2. Open a terminal in this folder and run:
   ```
   node server.js
   ```
3. Open http://localhost:8080 in two browser windows. In each one: **Profile → Create profile**, then
   **Play online**. Start a revolution in the first window, then join it from the second.

Friends on the same Wi-Fi can join at `http://<your computer's local IP>:8080`.

## Profiles

- **Create a profile** in the menu under **Profile**: a username (3–16 letters, numbers, dots, dashes or
  underscores, unique) and a password of at least 6 characters. No email is asked for or kept.
- **Sign in** on any device with the username and password. The game stays signed in on that device for
  90 days, until the player signs out or changes their password.
- **Edit your profile:** change your username (if the new one is free) and write a bio of up to 160
  characters. Records, saved games and points stay with the profile when the username changes; sign in with
  the new name afterwards. Other players in your revolution see the new name straight away.
- **What a profile keeps:** username, bio, records (best results, totals, last games) and the last 20
  saved games plus the latest autosave. Saves and records made before signing in move into the profile
  on the first sign-in. Signing out clears them from that device; they stay in the profile.
- **Records → Best players** lists the top players by their best single game, with wave and difficulty.
- **Passwords** are stored only as scrypt hashes. Wrong passwords are slowed down: 5 wrong tries lock that
  connection for a minute, 10 lock the profile for 5 minutes.

## How playing online works

- **A profile is needed** to start or join a revolution. Anyone can look at the list of live revolutions.
- **Start a revolution:** give it a name, pick **Public** (listed for everyone) or **Private** (hidden; share the
  5-letter code shown at the top right of the screen).
- **Join:** pick one from **Live revolutions**, which shows each one's wave, difficulty, number of rebels and
  leader, or type a private code. Up to 9 rebels per revolution. Joiners play on the leader's difficulty.
- **In a revolution:** everyone fights the same police, army and waves. Other players show as figures with
  blue names, and as blue dots on the map. Press **Enter** (or tap the revolution badge) to chat.
- **Points:** kills (10 police, up to 150 for a tank), 15 for each CPR revive, 25 × the wave number for each
  wave survived, and 300 for winning. They go on the shared leaderboard.
- **Online rules:** the world never pauses. Dying or being arrested doesn't end your game: you lose your
  weapons and get back up away from the police.
- **If the host leaves:** the longest-standing player takes over and the revolution carries on.

Under the hood, one player's game (the host) runs the police, army and waves and streams them to the others
about 12 times a second. Everyone else streams their own position and hits. The server only relays messages
and keeps the leaderboard, so it's light. At the biggest wave each player receives roughly 20 KB per second.

## Put it on the internet

Any host that runs Node.js and supports WebSockets works. You need: the start command `node server.js`
(or `npm start`), the `PORT` it gives you, and, if you want the leaderboard to survive restarts, a
persistent disk mounted where `DATA_DIR` points. Check each provider's current pricing yourself; it
changes often.

### Option A – Render (simplest)
1. Put this folder in a GitHub repository.
2. On render.com: **New → Web Service**, connect the repository.
3. Runtime: Node. Build command: leave empty (or `npm install`). Start command: `npm start`.
4. Add a persistent disk (for example mounted at `/data`) and set the environment variable `DATA_DIR=/data`.
5. Deploy. Render gives you an `https://….onrender.com` address with HTTPS: share it.

### Option B – Railway
1. Push the folder to GitHub, then **New Project → Deploy from GitHub repo** on railway.app.
2. It detects Node and runs `npm start`. Add a volume mounted at `/data` and set `DATA_DIR=/data`.
3. Under Networking, generate a public domain.

### Option C – Fly.io (uses the Dockerfile)
1. Install `flyctl`, then in this folder run `fly launch` (accept the Dockerfile, internal port 8080).
2. `fly volumes create data --size 1` and add to `fly.toml`:
   ```
   [mounts]
     source = "data"
     destination = "/data"
   ```
3. `fly deploy`. Your game is at `https://<app-name>.fly.dev`.

### Option D – Your own server (VPS)
1. On Ubuntu: install Node 22, copy this folder to `/opt/revolution`.
2. Run it as a service (systemd) with `Environment=PORT=8080 DATA_DIR=/opt/revolution/data`, or use `pm2 start server.js`.
3. Put Caddy in front for automatic HTTPS:
   ```
   your-domain.com {
     reverse_proxy localhost:8080
   }
   ```
   (Caddy passes WebSockets through automatically.) Point your domain's DNS at the server.

Use HTTPS in production: browsers then connect with secure WebSockets (`wss://`) automatically.

## Settings (environment variables)

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8080` | Port to listen on (hosts usually set this for you). |
| `MAX_PLAYERS` | `9` | Players per revolution (2–32). More players means more data per player. |
| `MAX_ROOMS` | `300` | Revolutions running at once. |
| `DATA_DIR` | `./data` | Where `scores.json` (the leaderboard) is saved. |
| `ALLOWED_ORIGINS` | empty | Comma-separated list such as `https://your-domain.com`. When set, only pages from those addresses can connect. |

Health check: `GET /health` returns `{ ok, online, rooms }`. The top 50 is at `GET /api/leaderboard`.

## Before you open it to the public

- **No password reset.** Profiles have no email, so a player who forgets their password can't recover the
  profile by themselves. Remind players to keep their password somewhere safe.
- **Back up `data/`.** It holds every profile. Use HTTPS in production so passwords travel encrypted.
- **Points and records can be faked** by someone who edits the game in their browser (records are capped to
  what a real game can reach). The server caps points at 300 per
  message and 1,500 per minute per player, which limits the damage but doesn't prevent it. Real protection
  needs the server to run the game itself (see next steps).
- **Names and chat** are cleaned of invisible characters and length-limited, but there's no profanity filter
  or reporting yet. Moderate, or add a filter, before a wide launch.
- **Rate limits:** each connection gets about 60 messages per second. Messages over 64 KB are refused.
- **The single-player artifact on claude.ai is unchanged.** This folder is the online edition.

## Suggested next steps

1. A way to recover a forgotten password (for example sign in with Apple or Google, or recovery codes).
2. A profanity filter and a report/mute button for chat and names.
3. A server-run world (the server simulates police and waves instead of a player's game) to stop cheating
   and survive any player leaving. This is the biggest change.
4. Regional servers if players are spread across continents.
