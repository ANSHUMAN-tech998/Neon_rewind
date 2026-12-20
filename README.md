# Neon Rewind

A 2-player online Tron light-cycle game with a one-use rewind. The server is
authoritative: it owns the game state, runs a fixed 80 ms tick loop, and streams
state to both clients. The browser client only sends input and renders.

## Run

```bash
cd neon-rewind
npm install
npm start
```

Open <http://localhost:3000> in two browsers (or two devices on the same
network). The server also prints its LAN URL at startup, e.g.
`http://192.168.1.20:3000` — use that from the other machine.

Enter the same 4-letter room code in both clients. The round starts
automatically with a 3-2-1 countdown.

## Controls

| Action | Keys |
| --- | --- |
| Turn | `WASD` or arrow keys |
| Rewind (once per round) | `Q` or `Space` |
| Emote | `1`-`4` or the on-screen emoji buttons |
| Mobile | Swipe on the canvas to turn, tap the large REWIND button to rewind |

## Rules

- Grid 60x40, one cell per tick, solid trails.
- Hitting a wall, any trail, or a head-on collision kills you. A head-on
  collision kills both players and is a draw (no point).
- You cannot reverse 180 degrees. At most one queued turn is applied per tick.
- First to 3 round wins takes the match, then both players can ready up for a
  rematch.
- Each player gets one rewind per round: it erases roughly the last 3 seconds
  of your own trail, snaps your head back to that point, and continues in the
  direction you were heading there. Freed cells become empty immediately.
- If your opponent disconnects mid-round, you win the round and see a notice.

## Pickups

Pickups spawn every ~4 seconds on empty cells (max 3 on the map) and are
collected by driving over them:

| Icon | Type | Effect |
| --- | --- | --- |
| Yellow bolt | Speed boost | Move 2 cells per tick for 3 seconds |
| Green ring | Wall-phase | Pass through trails (not map walls) for 2 seconds |
| Orange cross | Trail-bomb | Clears all trail cells within radius 4 of your head (heads are kept) |

## Architecture

```
neon-rewind/
  server.js          HTTP + WebSocket server, rooms, fixed tick loop, all game logic
  client/index.html  Canvas client (vanilla JS, no build step)
  package.json
```

- **Rooms** are keyed by 4-letter code. A third connection gets `Room full`.
- **Messages** client -> server: `{type:"join", room}`, `{type:"turn", dir}`,
  `{type:"rewind"}`, `{type:"emote", id}`, `{type:"ready"}`.
- **Messages** server -> client: `{type:"state", ...}` every tick,
  `{type:"round_over", winner, scores}`, `{type:"emote", id, player}`,
  `{type:"error", msg}`. Emotes are rate limited to one per 1.5 s per player.
- All game state (positions, trails, power-up timers, pickups, scores) lives on
  the server; the client renders exactly what it receives.

## Notes

- The HTTP server serves only `/` and `/index.html`; everything else is 404.
- Set `PORT` to override port 3000.
- If no clients are connected to a room it is discarded.
