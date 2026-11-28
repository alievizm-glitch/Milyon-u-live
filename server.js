const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const { execSync } = require('child_process');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

app.use(express.json());
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  next();
});

let currentTikTok = null;
let connectedUser = '';
let votes = { A: 0, B: 0, C: 0, D: 0 };
let userVotes = {};

function calcStats() {
  const total = votes.A + votes.B + votes.C + votes.D;
  if (total === 0) {
    return {
      type: 'votes',
      total: 0,
      counts: { A: 0, B: 0, C: 0, D: 0 },
      percents: { A: 0, B: 0, C: 0, D: 0 }
    };
  }

  const keys = ['A', 'B', 'C', 'D'];
  const raw = keys.map((k) => ({
    key: k,
    exact: (votes[k] / total) * 100,
    floor: Math.floor((votes[k] / total) * 100)
  }));

  let remainder = 100 - raw.reduce((s, x) => s + x.floor, 0);
  raw.sort((a, b) => (b.exact - b.floor) - (a.exact - a.floor));
  for (let i = 0; i < remainder; i++) {
    raw[i].floor += 1;
  }

  const percents = { A: 0, B: 0, C: 0, D: 0 };
  raw.forEach((x) => {
    percents[x.key] = x.floor;
  });

  return {
    type: 'votes',
    total,
    counts: { ...votes },
    percents
  };
}

function broadcast(payload) {
  const msg = JSON.stringify(payload);
  wss.clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(msg);
    }
  });
}

function extractChoice(text) {
  const clean = String(text || '').trim().toUpperCase();
  const match = clean.match(/^([ABCD])(?:[\s\)\.\!\:\-]|$)/);
  return match ? match[1] : null;
}

function handleCommentVote(userId, commentText) {
  const choice = extractChoice(commentText);
  if (!choice) return;

  const prev = userVotes[userId];
  if (prev === choice) return;

  if (prev && votes[prev] > 0) {
    votes[prev] -= 1;
  }
  userVotes[userId] = choice;
  votes[choice] += 1;

  broadcast(calcStats());
}

function loadConnectorWithDetail() {
  try {
    return { pkg: require('tiktok-live-connector'), installErr: null };
  } catch (e) {
    try {
      execSync('npm install --no-save tiktok-live-connector@^1.2.5', {
        stdio: 'pipe',
        timeout: 60000
      });
      return { pkg: require('tiktok-live-connector'), installErr: null };
    } catch (err) {
      const detail =
        (err && err.stderr && err.stderr.toString().trim().slice(-140)) ||
        (err && err.message) ||
        'npm install xetasi';
      return { pkg: null, installErr: detail };
    }
  }
}

function getConnectorClass(pkg) {
  if (!pkg) return null;
  return (
    pkg.WebcastPushConnection ||
    pkg.TikTokLiveConnection ||
    (pkg.default && (pkg.default.WebcastPushConnection || pkg.default.TikTokLiveConnection)) ||
    pkg.default ||
    pkg
  );
}

async function connectToTikTok(username) {
  const cleanUser = String(username || '').replace(/^@/, '').trim();
  if (!cleanUser) return { ok: false, error: 'İstifadəçi adı boşdur' };

  if (currentTikTok) {
    try { currentTikTok.disconnect(); } catch (e) {}
    currentTikTok = null;
  }

  connectedUser = cleanUser;

  const { pkg, installErr } = loadConnectorWithDetail();
  if (!pkg) {
    const errMsg = 'Paket qurulmadı (@' + cleanUser + '): ' + installErr;
    broadcast({ type: 'status', connected: false, text: errMsg });
    return { ok: false, error: errMsg };
  }

  try {
    const Connector = getConnectorClass(pkg);
    if (typeof Connector !== 'function') {
      throw new Error('Connector funksiyasi tapilmadi');
    }

    const conn = new Connector(cleanUser, {
      processInitialData: false,
      enableExtendedGiftInfo: false
    });

    conn.on('chat', (data) => {
      const uid = data.uniqueId || String(data.userId || data.nickname || '');
      if (uid) {
        handleCommentVote(uid, data.comment);
      }
    });

    conn.on('disconnected', () => {
      broadcast({ type: 'status', connected: false, text: 'TikTok bağlantısı kəsildi (@' + cleanUser + ')' });
    });

    conn.on('error', () => {});

    const state = await conn.connect();
    currentTikTok = conn;
    const msg = 'CANLI QOŞULDU: @' + cleanUser + ' (Otaq: ' + state.roomId + ')';
    broadcast({ type: 'status', connected: true, text: msg });
    return { ok: true, message: msg };
  } catch (err) {
    const reason = (err && err.message) || 'Bağlantı xətası';
    const errMsg = 'Qoşulmadı (@' + cleanUser + '): ' + reason;
    broadcast({ type: 'status', connected: false, text: errMsg });
    return { ok: false, error: errMsg };
  }
}

app.post('/connect-tiktok', async (req, res) => {
  const result = await connectToTikTok(req.body && req.body.username);
  res.json(result);
});

app.post('/reset', (req, res) => {
  votes = { A: 0, B: 0, C: 0, D: 0 };
  userVotes = {};
  broadcast(calcStats());
  res.json({ ok: true });
});

app.get('/', (req, res) => {
  res.status(200).send('OK - TikTok Milyoncu Serveri Aktivdir');
});

app.get('/health', (req, res) => {
  res.status(200).json({ ok: true });
});

wss.on('connection', (ws) => {
  ws.send(JSON.stringify(calcStats()));
  if (connectedUser) {
    ws.send(JSON.stringify({
      type: 'status',
      connected: Boolean(currentTikTok),
      text: currentTikTok ? 'CANLI QOŞULDU: @' + connectedUser : 'Gözlənilir: @' + connectedUser
    }));
  }
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err);
});

process.on('unhandledRejection', (err) => {
  console.error('Unhandled Rejection:', err);
});

const PORT = 8080;
server.listen(PORT, '0.0.0.0', () => {
  console.log('SERVER_LISTENING_ON_8080');
});
