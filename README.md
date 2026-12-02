# 100 Bots for Your Own Private Minecraft Server

Two parts:

| Folder | What it is |
|---|---|
| `bot-farm/` | Node.js process that logs **100 offline ("cracked") accounts** into your server and follows orders (attack / follow / goto / stop). Exposes a control API on `http://127.0.0.1:8765`. |
| `fabric-botmod/` | Fabric **26.3** client mod that adds `/attack`, `/follow`, `/bots ...` commands which call that API. |

> **Use this only on a server you own.** The accounts are just usernames on an
> offline-mode server — no real Mojang/Microsoft accounts are involved.

---

## 1. Server setup

Your client is 26.3, the bots speak protocol **26.1** (the newest version
mineflayer supports). So run the server on **26.3** and let older bots in:

1. Install **ViaVersion** + **ViaBackwards** on your Fabric server (download from Modrinth).
2. `server.properties`:

```properties
online-mode=false          # required - offline/cracked accounts
max-players=120            # you + 100 bots + friends
view-distance=6
simulation-distance=6
pvp=true
enforce-secure-profile=false
# Optional but recommended - then you can skip proxies entirely:
white-list=true
```

3. Add the bot names to `whitelist.json` / `usercache` as needed, e.g. names
   `bot1` … `bot100` (that's the default naming scheme).

## 2. Bot farm

```powershell
cd bot-farm
npm install
npm start
```

Edit `config.json` first:

* `leader` — **your in-game name**, the only one whose chat commands count.
* `host` / `port` — your server.
* `version` — leave at `"26.1"`.
* `botCount`, `namePrefix`, `startAt` — how the bots are named.

### Controlling

**In game (Fabric mod, see section 3):**
```
/attack Steve
/follow Steve
/bots goto 100 64 -30
/bots stop
/bots status
/bots say hello
```

**In game (no mod needed)** — as the configured `leader`, chat:
```
!attack Steve
!follow Steve
!goto 100 64 -30
!stop
!status
```

**From a terminal:**
```powershell
curl -X POST http://127.0.0.1:8765/attack -H "Content-Type: application/json" -d '{"player":"Steve"}'
curl -X POST http://127.0.0.1:8765/follow -H "Content-Type: application/json" -d '{"player":"Steve"}'
curl -X POST http://127.0.0.1:8765/goto   -H "Content-Type: application/json" -d '{"x":100,"y":64,"z":-30}'
curl -X POST http://127.0.0.1:8765/stop
curl http://127.0.0.1:8765/status
```

The API binds to `127.0.0.1` only — nothing can reach it from the network.

## 3. Fabric mod (your client)

Requirements: JDK 21, Gradle 9.6 (Loom 1.17 per Fabric's 26.3 announcement).

```powershell
cd fabric-botmod
gradle build
```

Copy `build\libs\botfarmctl-1.0.0.jar` into your client's `mods` folder, next to
**Fabric API 0.163.0+26.3**. If a version in `gradle.properties` has moved on,
grab current values from <https://fabricmc.net/develop>.

## About the bots' IP addresses

You asked for spoofed IPs so your server's anti-bot/IP-limit wouldn't trip.
Two facts:

1. **Real IP spoofing is impossible for Minecraft.** It's TCP: a spoofed source
   IP can never complete the 3-way handshake, so the connection would die
   instantly. Nobody can do this — it's not a limitation of this script.
2. **On your own server you don't need it.** Whitelisting the bot names (or
   deleting the plugin that kicks "too many connections from one IP") solves it
   completely and is 100x more reliable than proxies.

If you still want per-bot IPs for testing, that means **routing each bot
through a different proxy** — supported out of the box:

1. Copy `proxies.example.txt` to `proxies.txt` and fill in your proxies
   (`socks5://user:pass@host:port` or `http://user:pass@host:port`).
2. Set `"proxies": { "enabled": true, ... }` in `config.json`.
3. Each bot is stably assigned one proxy; the server then sees one IP per bot.

Only use proxies you own/are allowed to use. Using them to evade bans on
servers you don't own is against the rules of those servers — this project is a
testing tool for your private server.

## Performance notes (100 bots is a lot)

* The farm limits how many bots pathfind at once
  (`maxConcurrentPathfinders`, default 15); the rest walk straight toward the
  goal. Raise it if your CPU can take it.
* Keep `view-distance`/`simulation-distance` at 4–6; entity tracking is what
  kills the server with 100 players.
* Give the server 4–6 GB RAM, the bot farm ~2 GB
  (`node --max-old-space-size=3072 src/index.js`).
* Bots that can't see the target simply hold position until it comes into
  render distance.

## Troubleshooting

* **`unsupported protocol version`** — ViaVersion/ViaBackwards missing, or your
  mineflayer release doesn't know 26.1 yet; run `npm install mineflayer@latest`.
* **Kicked "you are not whitelisted / connection throttled"** — server is
  online-mode or has an IP-limit plugin; fix the server, not the bots.
* **`§c[bot farm] API unreachable`** in chat — `npm start` isn't running, or
  `apiPort` in `config.json` doesn't match `API` in `BotFarmClient.java`.
* **Bots stand still but are "attacking"** - the target is beyond their render
  distance; move closer or teleport them (`/bots goto`).

## Low-resource and large-farm tuning

- **Keep it light by default**: lower `botCount`/shards, raise `joinDelayMs`, and keep `statusIntervalMs >= 2000` if you don't need fast dashboard updates.
- **Memory guard**: `maxHeapMB` (default 1536) is used by the farm to pause top-up spawns at ~90% heap usage. Set lower on small machines.
- **Connection throttled / too many connections**: the farm now detects throttle kicks and backs off with jitter before retrying (config: `reconnect.throttleDelayMs`, default 20000). This does **not** bypass server protections. For large farms, configure **your own server** (disable/lower connection-throttle only where you control it, whitelist/offline-mode as intended, increase proxy/network capacity) and use legitimate proxies you own if you need per-connection IP separation.
- **Scaling toward 1k bots (your own server only)**: set `botCount` high, set `autoFill.startBots`/`autoFill.growStep` as desired, and set `autoFill.maxBots` to your target (e.g. 1000). When `botCount` is very large and `maxBots` is unset, the coordinator defaults to 1000 and applies a 10,000 safety ceiling. You can raise the ceiling explicitly with `BOTFARM_MAX_BOTS_HARD_CAP=<n>` (own hardware only); values above 10,000 still require explicit `autoFill.maxBots` and are not recommended on a single machine. Workers are sized by CPU (capped) to avoid runaway process count. Respect third-party server rules - do not attempt to bypass rate limits or bans.
