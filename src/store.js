const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const STORE_PATH = path.join(DATA_DIR, 'store.json');

const DEFAULT_STORE = {
  guilds: {},
  playlists: {},
  tickets: {},    // channelId -> ticket metadata
  giveaways: {},  // messageId -> giveaway metadata
  reminders: [],  // [{ id, userId, channelId, guildId, note, fireAt }]
  economy: {},    // "guildId:userId" -> { balance, lastDaily, won, lost, played }
  levels: {},     // "guildId:userId" -> { level, xp, totalXp, messages, voiceMinutes }
  inventory: {},  // "guildId:userId" -> { rodLevel, hasBoat, fishCaught, fish, seeds, crops, plots, duelWins, duelLosses }
};

let cache = null;

function ensureLoaded() {
  if (cache) return cache;
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(STORE_PATH)) {
      cache = { ...DEFAULT_STORE, ...JSON.parse(fs.readFileSync(STORE_PATH, 'utf8')) };
    } else {
      cache = JSON.parse(JSON.stringify(DEFAULT_STORE));
      save();
    }
  } catch {
    cache = JSON.parse(JSON.stringify(DEFAULT_STORE));
  }
  return cache;
}

function save() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(STORE_PATH, JSON.stringify(cache || DEFAULT_STORE, null, 2), 'utf8');
  } catch (err) {
    console.error('[Store] Save error:', err.message);
  }
}

function getGuildConfig(guildId) {
  const s = ensureLoaded();
  if (!s.guilds[guildId]) {
    s.guilds[guildId] = {
      djRoleId: null,
      requestChannelId: null,
      requestMessageId: null,
      mode247: false,
      defaultVolume: 80,
      language: 'tr',
      logChannelId: null,
      modLogChannelId: null,
      levelChannelId: null,
      ticketCategoryId: null,
      ticketSupportRoleId: null,
      ticketLogChannelId: null,
      ticketCounter: 0,
      ticketLimitPerUser: 2,
    };
  }
  return s.guilds[guildId];
}

function updateGuildConfig(guildId, patch) {
  const cfg = getGuildConfig(guildId);
  Object.assign(cfg, patch);
  save();
  return cfg;
}

function savePlaylist(scopeKey, name, tracks) {
  const s = ensureLoaded();
  const key = `${scopeKey}:${name.toLowerCase()}`;
  s.playlists[key] = {
    name,
    updatedAt: Date.now(),
    tracks: tracks.map((t) => ({
      title: t.title,
      author: t.author,
      durationSec: t.durationSec,
      thumbnail: t.thumbnail,
      source: t.source,
      url: t.url,
      searchQuery: t.searchQuery,
    })),
  };
  save();
  return s.playlists[key];
}

function getPlaylist(scopeKey, name) {
  const s = ensureLoaded();
  return s.playlists[`${scopeKey}:${name.toLowerCase()}`] || null;
}

function deletePlaylist(scopeKey, name) {
  const s = ensureLoaded();
  const key = `${scopeKey}:${name.toLowerCase()}`;
  if (!s.playlists[key]) return false;
  delete s.playlists[key];
  save();
  return true;
}

function listPlaylists(scopeKey) {
  const s = ensureLoaded();
  const prefix = `${scopeKey}:`;
  return Object.entries(s.playlists)
    .filter(([k]) => k.startsWith(prefix))
    .map(([, v]) => v);
}

// Tickets
function getTicket(channelId) {
  const s = ensureLoaded();
  return s.tickets[channelId] || null;
}

function setTicket(channelId, data) {
  const s = ensureLoaded();
  s.tickets[channelId] = data;
  save();
  return data;
}

function getGuildTickets(guildId) {
  const s = ensureLoaded();
  return Object.values(s.tickets).filter((t) => t.guildId === guildId);
}

// Giveaways
function setGiveaway(messageId, data) {
  const s = ensureLoaded();
  s.giveaways[messageId] = data;
  save();
  return data;
}

function getGiveaway(messageId) {
  const s = ensureLoaded();
  return s.giveaways[messageId] || null;
}

function listGiveaways() {
  const s = ensureLoaded();
  return Object.values(s.giveaways);
}

// Reminders
function addReminder(rem) {
  const s = ensureLoaded();
  s.reminders.push(rem);
  save();
  return rem;
}

function removeReminder(id) {
  const s = ensureLoaded();
  s.reminders = s.reminders.filter((r) => r.id !== id);
  save();
}

function listReminders() {
  const s = ensureLoaded();
  return s.reminders;
}

// Economy
const STARTING_BALANCE = 28075;

function getWallet(guildId, userId) {
  const s = ensureLoaded();
  if (!s.economy) s.economy = {};
  const key = `${guildId}:${userId}`;
  if (!s.economy[key]) {
    s.economy[key] = { balance: STARTING_BALANCE, lastDaily: 0, won: 0, lost: 0, played: 0 };
    save();
  }
  return s.economy[key];
}

function updateWallet(guildId, userId, patch) {
  const w = getWallet(guildId, userId);
  Object.assign(w, patch);
  save();
  return w;
}

function getGuildLeaderboard(guildId) {
  const s = ensureLoaded();
  if (!s.economy) return [];
  const prefix = `${guildId}:`;
  return Object.entries(s.economy)
    .filter(([k]) => k.startsWith(prefix))
    .map(([k, v]) => ({ userId: k.slice(prefix.length), ...v }))
    .sort((a, b) => (b.balance || 0) - (a.balance || 0));
}

// Levels
function getLevel(guildId, userId) {
  const s = ensureLoaded();
  if (!s.levels) s.levels = {};
  const key = `${guildId}:${userId}`;
  if (!s.levels[key]) {
    s.levels[key] = { level: 0, xp: 0, totalXp: 0, messages: 0, voiceMinutes: 0 };
  }
  return s.levels[key];
}

function updateLevel(guildId, userId, patch) {
  const entry = getLevel(guildId, userId);
  Object.assign(entry, patch);
  save();
  return entry;
}

function getLevelLeaderboard(guildId) {
  const s = ensureLoaded();
  if (!s.levels) return [];
  const prefix = `${guildId}:`;
  return Object.entries(s.levels)
    .filter(([k]) => k.startsWith(prefix))
    .map(([k, v]) => ({ userId: k.slice(prefix.length), ...v }))
    .sort((a, b) => (b.totalXp || 0) - (a.totalXp || 0) || (b.level || 0) - (a.level || 0));
}

// Inventory (Fishing, Farm, Duel)
function getInventory(guildId, userId) {
  const s = ensureLoaded();
  if (!s.inventory) s.inventory = {};
  const key = `${guildId}:${userId}`;
  if (!s.inventory[key]) {
    s.inventory[key] = {
      rodLevel: 1,
      hasBoat: false,
      fishCaught: 0,
      fish: {},
      seeds: {},
      crops: {},
      plots: [],
      duelWins: 0,
      duelLosses: 0,
    };
  }
  return s.inventory[key];
}

function updateInventory(guildId, userId, patch) {
  const inv = getInventory(guildId, userId);
  Object.assign(inv, patch);
  save();
  return inv;
}

module.exports = {
  getGuildConfig,
  updateGuildConfig,
  savePlaylist,
  getPlaylist,
  deletePlaylist,
  listPlaylists,
  getTicket,
  setTicket,
  getGuildTickets,
  setGiveaway,
  getGiveaway,
  listGiveaways,
  addReminder,
  removeReminder,
  listReminders,
  getWallet,
  updateWallet,
  getGuildLeaderboard,
  getLevel,
  updateLevel,
  getLevelLeaderboard,
  getInventory,
  updateInventory,
};
