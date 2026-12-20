// Neon Rewind - server-authoritative 2-player Tron light-cycle game.
// Serves client/index.html over HTTP and runs the game over WebSockets.

'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = process.env.PORT || 3000;

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------
const TICK_MS = 80;                                   // fixed game tick
const W = 60;                                         // grid width
const H = 40;                                         // grid height
const ROUNDS_TO_WIN = 3;                              // match length
const COUNTDOWN_MS = 3000;                            // 3-2-1 before a round
const REWIND_MS = 3000;                               // trail erased by rewind
const REWIND_TICKS = Math.round(REWIND_MS / TICK_MS);
const PICKUP_SPAWN_MS = 4000;                         // pickup spawn cadence
const MAX_PICKUPS = 3;                                // max pickups on the map
const SPEED_MS = 3000;                                // speed boost duration
const PHASE_MS = 2000;                                // wall-phase duration
const BOMB_RADIUS = 4;                                // trail-bomb radius
const EMOTE_COOLDOWN_MS = 1500;                       // per-player emote rate limit

const DIRS = {
  up: { x: 0, y: -1 },
  down: { x: 0, y: 1 },
  left: { x: -1, y: 0 },
  right: { x: 1, y: 0 },
};
const PICKUP_TYPES = ['speed', 'phase', 'bomb'];

// Room code -> room object.
const rooms = new Map();

// ---------------------------------------------------------------------------
// Game state
// ---------------------------------------------------------------------------
function makePlayer(index, x, y, dir) {
  return {
    index,
    x,
    y,
    dir: { ...dir },
    alive: true,
    // Ordered oldest -> newest. Each cell stores when it was laid and the
    // direction the player was travelling; rewind restores both.
    trail: [{ x, y, tick: 0, dir: { ...dir } }],
    pendingDir: null,                                 // one buffered turn per tick
    rewindAvailable: true,
    speedMs: 0,
    phaseMs: 0,
  };
}

function createRoom(code) {
  return {
    code,
    slots: [null, null],                              // { ws, index } or null
    scores: [0, 0],
    phase: 'waiting',                                 // waiting|countdown|playing|round_over|match_over
    countdownMs: 0,
    ready: [false, false],
    winner: null,                                     // 0 | 1 | 'draw'
    notice: null,                                     // shown in overlays (e.g. disconnect)
    emoteAt: [0, 0],                                  // last emote timestamp per player
    game: null,
  };
}

function startRound(room) {
  room.phase = 'countdown';
  room.countdownMs = COUNTDOWN_MS;
  room.ready = [false, false];
  room.winner = null;
  room.notice = null;
  room.game = {
    tick: 0,
    spawnMs: 0,
    pickups: [],
    players: [
      makePlayer(0, 10, Math.floor(H / 2), DIRS.right),
      makePlayer(1, W - 11, Math.floor(H / 2), DIRS.left),
    ],
  };
}

function endRound(room, winner) {
  room.phase = 'round_over';
  room.winner = winner;
  room.ready = [false, false];
  if (winner !== 'draw') {
    room.scores[winner] += 1;
    if (room.scores[winner] >= ROUNDS_TO_WIN) room.phase = 'match_over';
  }
  broadcast(room);
  for (const slot of room.slots) {
    if (slot) send(slot.ws, { type: 'round_over', winner, scores: room.scores });
  }
}

function collectPickup(g, p) {
  const idx = g.pickups.findIndex((pk) => pk.x === p.x && pk.y === p.y);
  if (idx === -1) return;
  const pk = g.pickups[idx];
  g.pickups.splice(idx, 1);

  if (pk.type === 'speed') {
    p.speedMs = SPEED_MS;
  } else if (pk.type === 'phase') {
    p.phaseMs = PHASE_MS;
  } else if (pk.type === 'bomb') {
    // Clear all trail cells within the blast radius, never a head cell.
    for (const q of g.players) {
      q.trail = q.trail.filter((c) => {
        if (c.x === q.x && c.y === q.y) return true;
        const dx = c.x - p.x;
        const dy = c.y - p.y;
        return dx * dx + dy * dy > BOMB_RADIUS * BOMB_RADIUS;
      });
    }
  }
}

function spawnPickup(g) {
  const occupied = new Set();
  for (const p of g.players) for (const c of p.trail) occupied.add(`${c.x},${c.y}`);
  for (const pk of g.pickups) occupied.add(`${pk.x},${pk.y}`);

  const empty = [];
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      if (!occupied.has(`${x},${y}`)) empty.push({ x, y });
    }
  }
  if (empty.length === 0) return;

  const cell = empty[Math.floor(Math.random() * empty.length)];
  const type = PICKUP_TYPES[Math.floor(Math.random() * PICKUP_TYPES.length)];
  g.pickups.push({ x: cell.x, y: cell.y, type });
}

// Rewind: cut the last ~3 seconds off the player's trail, snap the head back
// to where that cut lands, and keep the direction stored on that cell.
function tryRewind(room, index) {
  if (room.phase !== 'playing' || !room.game) return;
  const p = room.game.players[index];
  if (!p || !p.alive || !p.rewindAvailable || p.trail.length < 2) return;

  const targetTick = room.game.tick - REWIND_TICKS;
  let cut = 0;                                        // fall back to round start
  for (let i = p.trail.length - 1; i >= 0; i -= 1) {
    if (p.trail[i].tick <= targetTick) {
      cut = i;
      break;
    }
  }

  const cell = p.trail[cut];
  p.trail = p.trail.slice(0, cut + 1);                // freed cells are gone immediately
  p.x = cell.x;
  p.y = cell.y;
  p.dir = { ...cell.dir };
  p.pendingDir = null;
  p.rewindAvailable = false;
}

function stepGame(room, dt) {
  const g = room.game;
  g.tick += 1;

  for (const p of g.players) {
    p.speedMs = Math.max(0, p.speedMs - dt);
    p.phaseMs = Math.max(0, p.phaseMs - dt);
  }

  // Apply one buffered turn per tick. Reversing and no-ops are ignored.
  for (const p of g.players) {
    if (!p.alive || !p.pendingDir) continue;
    const v = DIRS[p.pendingDir];
    p.pendingDir = null;
    if (v.x === -p.dir.x && v.y === -p.dir.y) continue;
    if (v.x === p.dir.x && v.y === p.dir.y) continue;
    p.dir = { ...v };
  }

  // A speed boost moves 2 cells per tick. Each sub-step is resolved
  // simultaneously for both players so collisions stay fair.
  const steps = g.players.map((p) => (p.speedMs > 0 ? 2 : 1));
  const maxSteps = Math.max(...steps);
  const dead = [false, false];

  for (let step = 0; step < maxSteps; step += 1) {
    const movers = [];
    for (let i = 0; i < 2; i += 1) {
      if (g.players[i].alive && !dead[i] && step < steps[i]) movers.push(i);
    }
    if (movers.length === 0) break;

    const targets = {};
    for (const i of movers) {
      const p = g.players[i];
      targets[i] = { x: p.x + p.dir.x, y: p.y + p.dir.y };
    }

    // Head-on collision (same target cell). Wall-phase players pass through.
    if (movers.length === 2) {
      const a = targets[movers[0]];
      const b = targets[movers[1]];
      if (a.x === b.x && a.y === b.y) {
        for (const i of movers) {
          if (g.players[i].phaseMs <= 0) dead[i] = true;
        }
      }
    }

    // Occupancy is rebuilt each sub-step so trails laid earlier in this tick
    // are already solid.
    const occupied = new Set();
    for (const p of g.players) {
      for (const c of p.trail) occupied.add(`${c.x},${c.y}`);
    }

    for (const i of movers) {
      if (dead[i]) continue;
      const p = g.players[i];
      const t = targets[i];
      if (t.x < 0 || t.x >= W || t.y < 0 || t.y >= H) {
        dead[i] = true;
        continue;
      }
      if (p.phaseMs > 0) continue;                    // wall-phase ignores trails
      if (occupied.has(`${t.x},${t.y}`)) dead[i] = true;
    }

    for (const i of movers) {
      if (dead[i]) continue;
      const p = g.players[i];
      const t = targets[i];
      p.x = t.x;
      p.y = t.y;
      p.trail.push({ x: t.x, y: t.y, tick: g.tick, dir: { ...p.dir } });
      collectPickup(g, p);
    }

    for (const i of movers) {
      if (dead[i]) g.players[i].alive = false;
    }
    if (g.players.every((p) => !p.alive)) break;
  }

  // Pickup spawning on empty cells.
  g.spawnMs += dt;
  if (g.spawnMs >= PICKUP_SPAWN_MS) {
    g.spawnMs -= PICKUP_SPAWN_MS;
    if (g.pickups.length < MAX_PICKUPS) spawnPickup(g);
  }

  const alive = g.players.filter((p) => p.alive);
  if (alive.length === 0) endRound(room, 'draw');
  else if (alive.length === 1) endRound(room, alive[0].index);
}

// ---------------------------------------------------------------------------
// Wire protocol
// ---------------------------------------------------------------------------
function send(ws, obj) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

function stateFor(room, index) {
  const g = room.game;
  return {
    type: 'state',
    you: index,
    room: room.code,
    phase: room.phase,
    scores: room.scores,
    countdown: room.phase === 'countdown' ? Math.max(1, Math.ceil(room.countdownMs / 1000)) : 0,
    winner: room.winner,
    notice: room.notice,
    ready: room.ready,
    w: W,
    h: H,
    tick: g ? g.tick : 0,
    players: g
      ? g.players.map((p) => ({
          x: p.x,
          y: p.y,
          dir: p.dir,
          alive: p.alive,
          trail: p.trail.map((c) => [c.x, c.y]),
          rewind: p.rewindAvailable,
          speedMs: Math.round(p.speedMs),
          phaseMs: Math.round(p.phaseMs),
        }))
      : [],
    pickups: g ? g.pickups.map((pk) => ({ x: pk.x, y: pk.y, type: pk.type })) : [],
  };
}

function broadcast(room) {
  for (const slot of room.slots) {
    if (slot) send(slot.ws, stateFor(room, slot.index));
  }
}

// ---------------------------------------------------------------------------
// Message handlers
// ---------------------------------------------------------------------------
function handleJoin(ws, msg) {
  if (ws.room) return;                                // one room per connection
  const code = String(msg.room || '').toUpperCase().trim();
  if (!/^[A-Z]{4}$/.test(code)) {
    send(ws, { type: 'error', msg: 'Room code must be 4 letters.' });
    return;
  }

  let room = rooms.get(code);
  if (!room) {
    room = createRoom(code);
    rooms.set(code, room);
  }

  let index = -1;
  if (!room.slots[0]) index = 0;
  else if (!room.slots[1]) index = 1;
  if (index === -1) {
    send(ws, { type: 'error', msg: 'Room full.' });
    return;
  }

  room.slots[index] = { ws, index };
  room.ready[index] = false;
  room.emoteAt[index] = 0;
  ws.room = room;
  ws.index = index;

  // Game starts as soon as two players are in an idle room.
  const bothHere = room.slots[0] && room.slots[1];
  if (bothHere && room.phase === 'waiting') startRound(room);

  broadcast(room);
}

function handleTurn(ws, msg) {
  const room = ws.room;
  if (!room || room.phase !== 'playing' || !room.game) return;
  const p = room.game.players[ws.index];
  if (!p || !p.alive || !DIRS[msg.dir]) return;
  p.pendingDir = msg.dir;                             // buffer one turn; newest wins
}

function handleRewind(ws) {
  if (!ws.room) return;
  tryRewind(ws.room, ws.index);
}

function handleEmote(ws, msg) {
  const room = ws.room;
  if (!room || ws.index < 0) return;
  if (!room.slots[0] || !room.slots[1]) return;
  const id = msg.id;
  if (!Number.isInteger(id) || id < 0 || id > 3) return;

  const now = Date.now();
  if (now - room.emoteAt[ws.index] < EMOTE_COOLDOWN_MS) return;
  room.emoteAt[ws.index] = now;

  for (const slot of room.slots) {
    if (slot) send(slot.ws, { type: 'emote', id, player: ws.index });
  }
}

function handleReady(ws) {
  const room = ws.room;
  if (!room || ws.index < 0) return;
  if (room.phase !== 'round_over' && room.phase !== 'match_over') return;

  room.ready[ws.index] = true;
  const bothHere = room.slots[0] && room.slots[1];
  if (bothHere && room.ready[0] && room.ready[1]) {
    if (room.phase === 'match_over') room.scores = [0, 0]; // rematch resets the match
    startRound(room);
  }
  broadcast(room);
}

function handleClose(ws) {
  const room = ws.room;
  if (!room) return;
  const index = ws.index;
  room.slots[index] = null;
  ws.room = null;

  if (!room.slots[0] && !room.slots[1]) {
    rooms.delete(room.code);
    return;
  }

  const other = room.slots[1 - index];
  room.ready = [false, false];

  if (room.phase === 'countdown' || room.phase === 'playing') {
    // Abandoned round: the remaining player wins it and sees a notice.
    room.phase = 'round_over';
    room.winner = other.index;
    room.scores[other.index] += 1;
    room.notice = 'Opponent disconnected.';
    if (room.scores[other.index] >= ROUNDS_TO_WIN) room.phase = 'match_over';
    broadcast(room);
    send(other.ws, { type: 'round_over', winner: other.index, scores: room.scores });
  } else {
    room.notice = 'Opponent left.';
    broadcast(room);
  }
}

// ---------------------------------------------------------------------------
// HTTP + WebSocket server
// ---------------------------------------------------------------------------
const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/index.html') {
    fs.readFile(path.join(__dirname, 'client', 'index.html'), (err, data) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('Client not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(data);
    });
    return;
  }
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('ok');
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});

const wss = new WebSocketServer({ server });

wss.on('connection', (ws) => {
  ws.room = null;
  ws.index = -1;

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;

    if (msg.type === 'join') handleJoin(ws, msg);
    else if (msg.type === 'turn') handleTurn(ws, msg);
    else if (msg.type === 'rewind') handleRewind(ws);
    else if (msg.type === 'emote') handleEmote(ws, msg);
    else if (msg.type === 'ready') handleReady(ws);
  });

  ws.on('close', () => handleClose(ws));
});

// Fixed server tick: advance every room, then push state to its players.
setInterval(() => {
  for (const room of rooms.values()) {
    if (room.phase === 'countdown') {
      room.countdownMs -= TICK_MS;
      if (room.countdownMs <= 0) room.phase = 'playing';
    } else if (room.phase === 'playing') {
      stepGame(room, TICK_MS);
    }
    broadcast(room);
  }
}, TICK_MS);

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Neon Rewind listening on http://localhost:${PORT}`);
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const addr of nets[name] || []) {
      if (addr.family === 'IPv4' && !addr.internal) {
        console.log(`  LAN: http://${addr.address}:${PORT}  (${name})`);
      }
    }
  }
});
