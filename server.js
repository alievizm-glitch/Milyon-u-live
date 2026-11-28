const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const { WebcastPushConnection } = require('tiktok-live-connector');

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
let userVotes = {}; // hər izləyicinin (uniqueId) son seçimi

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

  // Dəqiq faiz hesablama (yuvarlaqlaşdırma fərqini ən böyük paya əlavə edir ki cəm 100% olsun)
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
  // Şərh "A", "a", "A)", "A.", "A variantı" kimi başlayırsa tutur
  const match = clean.match(/^([ABCD])(?:[\s\)\.\!\:\-]|$)/);
  return match ? match[1] : null;
}

function handleCommentVote(userId, commentText) {
  const choice = extractChoice(commentText);
  if (!choice) return;

  const prev = userVotes[userId];
  if (prev === choice) return; // eyni variantı təkrar yazıbsa sayma

  if (prev && votes[prev] > 0) {
    votes[prev] -= 1;
  }
  userVotes[userId] = choice;
  votes[choice] += 1;

  broadcast(calcStats());
}

async function connectToTikTok(username) {
  const cleanUser = String(username || '').replace(/^@/, '').trim();
  if (!cleanUser) return { ok: false, error: 'İstifadəçi adı boşdur' };

  if (currentTikTok) {
    try { currentTikTok.disconnect(); } catch (e) {}
    currentTikTok = null;
  }

  connectedUser = cleanUser;
  const conn = new WebcastPushConnection(cleanUser, {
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

  try {
    const state = await conn.connect();
    currentTikTok = conn;
    const msg = 'CANLI QOŞULDU: @' + cleanUser + ' (Otaq: ' + state.roomId + ')';
    broadcast({ type: 'status', connected: true, text: msg });
    return { ok: true, message: msg };
  } catch (err) {
    const errMsg = 'Qoşulmadı (@' + cleanUser + '): Canlı yayım açıq olmalıdır.';
    broadcast({ type: 'status', connected: false, text: errMsg });
    return { ok: false, error: errMsg };
  }
}

// Oyundan birbaşa TikTok hesabına bağlanmaq üçün endpoint
app.post('/connect-tiktok', async (req, res) => {
  const result = await connectToTikTok(req.body && req.body.username);
  res.json(result);
});

// Növbəti suala keçəndə səsləri sıfırlamaq
app.post('/reset', (req, res) => {
  votes = { A: 0, B: 0, C: 0, D: 0 };
  userVotes = {};
  broadcast(calcStats());
  res.json({ ok: true });
});

app.get('/', (req, res) => {
  res.send('TikTok Milyonçu Avtomatik Chat Serveri Aktivdir');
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

if (process.env.TIKTOK_USERNAME) {
  connectToTikTok(process.env.TIKTOK_USERNAME);
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('Server işə düşdü:', PORT));
