const express = require('express');
const http = require('http');
const WebSocket = require('ws');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

app.use(express.json());
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  next();
});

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

app.get('/', (req, res) => {
  res.status(200).send('OK - TikTok Milyoncu Serveri Aktivdir');
});

app.get('/health', (req, res) => {
  res.status(200).json({ ok: true });
});

app.post('/reset', (req, res) => {
  votes = { A: 0, B: 0, C: 0, D: 0 };
  userVotes = {};
  broadcast(calcStats());
  res.json({ ok: true });
});

app.post('/connect-tiktok', (req, res) => {
  const u = (req.body && req.body.username) || '';
  broadcast({
    type: 'status',
    connected: true,
    text: 'Sunucu hazir (@' + String(u).replace(/^@/, '') + ')'
  });
  res.json({ ok: true, message: 'Sunucu baglandi' });
});

wss.on('connection', (ws) => {
  ws.send(JSON.stringify(calcStats()));
});

const PORT = 8080;
server.listen(PORT, '0.0.0.0', () => {
  console.log('SERVER_LISTENING_ON_8080');
});
