const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const store = require('./store');

const ACTIVITY_DIR = path.join(__dirname, '..', 'activity');
const DEFAULT_PORT = Number(process.env.PORT || process.env.ACTIVITY_PORT || 3080);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

// roomId -> Map<playerId, { ws, id, guildId, userId, username, avatarUrl, x, y, scene, inExpedition, facing, moving, inBoat, look, equipSlot }>
const rooms = new Map();

function getRoom(roomId) {
  if (!rooms.has(roomId)) rooms.set(roomId, new Map());
  return rooms.get(roomId);
}

function serializePlayer(p) {
  return {
    id: p.id,
    userId: p.userId,
    username: p.username,
    avatarUrl: p.avatarUrl,
    x: p.x,
    y: p.y,
    scene: p.scene,
    inExpedition: !!p.inExpedition,
    facing: p.facing || 1,
    moving: !!p.moving,
    inBoat: !!p.inBoat,
    look: p.look || null,
    equipSlot: p.equipSlot || 0,
  };
}

function broadcast(roomId, payload, excludeId = null) {
  const room = rooms.get(roomId);
  if (!room) return;
  const msg = JSON.stringify(payload);
  for (const [id, p] of room.entries()) {
    if (id === excludeId) continue;
    if (p.ws.readyState === 1) {
      try { p.ws.send(msg); } catch {}
    }
  }
}

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function sendJson(res, status, data) {
  setCors(res);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 16384) {
        req.destroy();
        reject(new Error('Body too large'));
      }
    });
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}); }
      catch (err) { reject(err); }
    });
    req.on('error', reject);
  });
}

function sanitizeGuildId(raw) {
  const fallback = process.env.GUILD_ID || 'global';
  const id = String(raw || '').trim();
  return /^\d{15,22}$/.test(id) ? id : fallback;
}

function sanitizeUserId(raw) {
  const id = String(raw || '').trim();
  return id ? id.slice(0, 48) : null;
}

function startActivityServer(client) {
  const server = http.createServer(async (req, res) => {
    setCors(res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = decodeURIComponent(url.pathname);

    if (pathname === '/health') {
      let playerCount = 0;
      for (const r of rooms.values()) playerCount += r.size;
      return sendJson(res, 200, { ok: true, rooms: rooms.size, players: playerCount });
    }

    if (pathname === '/api/wallet' && req.method === 'GET') {
      const guildId = sanitizeGuildId(url.searchParams.get('guildId'));
      const userId = sanitizeUserId(url.searchParams.get('userId'));
      if (!userId) return sendJson(res, 400, { error: 'userId required' });
      const w = store.getWallet(guildId, userId);
      return sendJson(res, 200, { guildId, userId, balance: w.balance });
    }

    if (pathname === '/api/leaderboard' && req.method === 'GET') {
      const guildId = sanitizeGuildId(url.searchParams.get('guildId'));
      const rows = store.getGuildLeaderboard(guildId).slice(0, 15).map((r) => {
        const user = client?.users?.cache?.get(r.userId);
        return {
          userId: r.userId,
          username: user ? (user.globalName || user.username) : `Oyuncu ${String(r.userId).slice(-4)}`,
          avatarUrl: user ? user.displayAvatarURL({ size: 64, extension: 'png' }) : null,
          balance: Math.round(r.balance || 0),
        };
      });
      return sendJson(res, 200, { guildId, rows });
    }

    if (pathname === '/api/wallet/delta' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const guildId = sanitizeGuildId(body.guildId);
        const userId = sanitizeUserId(body.userId);
        const delta = Math.round(Number(body.delta) || 0);
        if (!userId) return sendJson(res, 400, { error: 'userId required' });
        if (!Number.isFinite(delta) || Math.abs(delta) > 5_000_000) {
          return sendJson(res, 400, { error: 'invalid delta' });
        }
        const w = store.getWallet(guildId, userId);
        const nextBalance = w.balance + delta;
        if (nextBalance < 0) {
          return sendJson(res, 409, { error: 'insufficient_balance', balance: w.balance });
        }
        const updated = store.updateWallet(guildId, userId, { balance: nextBalance });
        // Push updated balance to any active WS connection for this user
        for (const room of rooms.values()) {
          for (const p of room.values()) {
            if (p.guildId === guildId && p.userId === userId && p.ws.readyState === 1) {
              try { p.ws.send(JSON.stringify({ type: 'balance', balance: updated.balance })); } catch {}
            }
          }
        }
        return sendJson(res, 200, { guildId, userId, balance: updated.balance });
      } catch {
        return sendJson(res, 400, { error: 'invalid json' });
      }
    }

    // Serve static files from activity/ for easy local or tunneled play
    let filePath = pathname === '/' ? '/index.html' : pathname;
    const resolved = path.normalize(path.join(ACTIVITY_DIR, filePath));
    if (!resolved.startsWith(ACTIVITY_DIR)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    fs.readFile(resolved, (err, data) => {
      if (err) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const ext = path.extname(resolved).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
      res.end(data);
    });
  });

  const wss = new WebSocketServer({ server });

  wss.on('connection', (ws) => {
    let player = null;
    let roomId = null;

    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'join') {
        const nextRoom = String(msg.room || process.env.GUILD_ID || 'sci-main').slice(0, 80);
        const guildId = sanitizeGuildId(msg.guildId);
        const userId = sanitizeUserId(msg.userId) || `guest_${crypto.randomBytes(4).toString('hex')}`;
        const username = String(msg.username || 'Oyuncu').trim().slice(0, 32) || 'Oyuncu';
        const avatarUrl = typeof msg.avatarUrl === 'string' && /^https?:\/\//.test(msg.avatarUrl) ? msg.avatarUrl.slice(0, 300) : null;
        const id = crypto.randomBytes(6).toString('hex');

        // Resolve real Discord avatar/username from bot cache if userId is a real snowflake
        let resolvedName = username;
        let resolvedAvatar = avatarUrl;
        if (client && /^\d{15,22}$/.test(userId)) {
          const cached = client.users?.cache?.get(userId);
          if (cached) {
            if (!msg.username || msg.username === 'Sen') resolvedName = cached.username;
            if (!resolvedAvatar) resolvedAvatar = cached.displayAvatarURL({ extension: 'png', size: 128 });
          }
        }

        const isRealDiscordUser = /^\d{15,22}$/.test(userId);
        const balance = isRealDiscordUser ? store.getWallet(guildId, userId).balance : null;

        // Clean up previous room if rejoining
        if (player && roomId && rooms.has(roomId)) {
          rooms.get(roomId).delete(player.id);
          broadcast(roomId, { type: 'player_leave', id: player.id }, player.id);
        }

        roomId = nextRoom;
        player = {
          ws,
          id,
          guildId,
          userId,
          isRealDiscordUser,
          username: resolvedName,
          avatarUrl: resolvedAvatar,
          x: Number(msg.x) || 1200,
          y: Number(msg.y) || 865,
          scene: String(msg.scene || 'town').slice(0, 16),
          inExpedition: !!msg.inExpedition,
          facing: msg.facing === -1 ? -1 : 1,
          moving: !!msg.moving,
          inBoat: !!msg.inBoat,
          look: msg.look && typeof msg.look === 'object' ? msg.look : null,
          equipSlot: Number(msg.equipSlot) || 0,
        };

        const room = getRoom(roomId);
        const existing = [...room.values()].map(serializePlayer);
        room.set(id, player);

        ws.send(JSON.stringify({
          type: 'welcome',
          id,
          room: roomId,
          userId,
          username: resolvedName,
          avatarUrl: resolvedAvatar,
          syncedWallet: isRealDiscordUser,
          balance,
          players: existing,
        }));

        broadcast(roomId, { type: 'player_join', player: serializePlayer(player) }, id);
        return;
      }

      if (!player || !roomId) return;

      if (msg.type === 'move') {
        if (Number.isFinite(Number(msg.x))) player.x = Number(msg.x);
        if (Number.isFinite(Number(msg.y))) player.y = Number(msg.y);
        if (typeof msg.scene === 'string') player.scene = msg.scene.slice(0, 16);
        player.inExpedition = !!msg.inExpedition;
        player.facing = msg.facing === -1 ? -1 : 1;
        player.moving = !!msg.moving;
        player.inBoat = !!msg.inBoat;
        if (msg.look && typeof msg.look === 'object') player.look = msg.look;
        if (Number.isFinite(Number(msg.equipSlot))) player.equipSlot = Number(msg.equipSlot);
        broadcast(roomId, { type: 'player_move', ...serializePlayer(player) }, player.id);
        return;
      }

      if (msg.type === 'chat') {
        const text = String(msg.text || '').trim().slice(0, 100);
        if (!text) return;
        broadcast(roomId, {
          type: 'chat',
          id: player.id,
          username: player.username,
          text,
          ts: Date.now(),
        }, player.id);
        return;
      }

      if (msg.type === 'get_balance') {
        if (!player.isRealDiscordUser) return;
        const w = store.getWallet(player.guildId, player.userId);
        ws.send(JSON.stringify({ type: 'balance', balance: w.balance }));
        return;
      }

      if (msg.type === 'balance_delta') {
        if (!player.isRealDiscordUser) return;
        const delta = Math.round(Number(msg.delta) || 0);
        if (!Number.isFinite(delta) || delta === 0 || Math.abs(delta) > 5_000_000) return;
        const w = store.getWallet(player.guildId, player.userId);
        const nextBalance = Math.max(0, w.balance + delta);
        const updated = store.updateWallet(player.guildId, player.userId, { balance: nextBalance });
        ws.send(JSON.stringify({ type: 'balance', balance: updated.balance }));
      }
    });

    ws.on('close', () => {
      if (player && roomId && rooms.has(roomId)) {
        const room = rooms.get(roomId);
        room.delete(player.id);
        if (room.size === 0) rooms.delete(roomId);
        broadcast(roomId, { type: 'player_leave', id: player.id }, player.id);
      }
    });
  });

  server.listen(DEFAULT_PORT, '0.0.0.0', () => {
    console.log(`[ActivityServer] SCI Glade Multiplayer & Cüzdan Senkronizasyonu aktif: http://0.0.0.0:${DEFAULT_PORT}`);
  });

  server.on('error', (err) => {
    console.error('[ActivityServer] Hata:', err.message);
  });

  return server;
}

module.exports = { startActivityServer };
