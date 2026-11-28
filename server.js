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

const TIKTOK_USERNAME = process.env.TIKTOK_USERNAME || '';

let votes = { A: 0, B: 0, C: 0, D: 0 };
let userVotes = {}; // hər izləyici üçün son səs

function getStats() {
  const total = votes.A + votes.B + votes.C + votes.D;
  const pct = (n) => (total === 0 ? 0 : Math.round((n / total) * 100));
  return {
    type: 'votes',
    total,
    counts: votes,
    percents: {
      A: pct(votes.A),
      B: pct(votes.B),
      C: pct(votes.C),
      D: pct(votes.D)
    }
  };
}

function broadcast(data) {
  const msg = JSON.stringify(data);
  wss.clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(msg);
    }
  });
}

function registerVote(userId, choice) {
  const clean = String(choice || '').trim().toUpperCase();
  if (!['A', 'B', 'C', 'D'].includes(clean)) return;

  const prev = userVotes[userId];
  if (prev && votes[prev] > 0) {
    votes[prev] -= 1;
  }
  userVotes[userId] = clean;
  votes[clean] += 1;

  broadcast(getStats());
}

// Səsləri sıfırlamaq üçün endpoint
app.post('/reset', (req, res) => {
  votes = { A: 0, B: 0, C: 0, D: 0 };
  userVotes = {};
  broadcast(getStats());
  res.json({ ok: true });
});

// Test üçün səs göndərmək (canlı yayımda olmasan belə yoxlamaq üçün)
app.post('/test-vote', (req, res) => {
  const { user = 'test_user', choice = 'A' } = req.body || {};
  registerVote(user, choice);
  res.json({ ok: true, stats: getStats() });
});

app.get('/', (req, res) => {
  res.send('Milyoncu Live Server işləyir!');
});

wss.on('connection', (ws) => {
  ws.send(JSON.stringify(getStats()));
});

if (TIKTOK_USERNAME) {
  const tiktokLive = new WebcastPushConnection(TIKTOK_USERNAME);

  tiktokLive
    .connect()
    .then((state) => {
      console.log('TikTok LIVE qoşuldu:', state.roomId);
      broadcast({ type: 'status', text: 'TikTok LIVE qoşuldu: @' + TIKTOK_USERNAME });
    })
    .catch((err) => {
      console.log('TikTok qoşulma xətası:', err.message);
      broadcast({ type: 'status', text: 'TikTok LIVE gözlənilir (yayım aktiv olmalıdır)' });
    });

  tiktokLive.on('chat', (data) => {
    const comment = (data.comment || '').trim().toUpperCase();
    if (['A', 'B', 'C', 'D'].includes(comment)) {
      registerVote(data.uniqueId || data.nickname || Math.random().toString(), comment);
    }
  });
} else {
  console.log('TIKTOK_USERNAME təyin edilməyib.');
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log('Server port:', PORT);
});
