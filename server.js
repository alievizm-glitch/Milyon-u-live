const express = require('express');
const http = require('http');
const https = require('https');
const WebSocket = require('ws');
const zlib = require('zlib');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

app.use(express.json());
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  next();
});

let currentPollTimer = null;
let connectedUser = '';
let activeRoomId = '';
let seenCommentIds = new Set();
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
  const match = clean.match(/^\(?([ABCD])(?:[\s\)\.\!\:\-]|$)/);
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

  console.log('VOTE_REGISTERED:', userId, choice, 'FROM:', commentText);
  broadcast(calcStats());
}

function httpsRequest(url, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          'Accept': 'application/json, text/html, */*',
          'Accept-Language': 'az,tr;q=0.9,en-US;q=0.8,en;q=0.7',
          'Referer': 'https://www.tiktok.com/',
          ...extraHeaders
        },
        timeout: 12000
      },
      (res) => {
        const chunks = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const enc = (res.headers['content-encoding'] || '').toLowerCase();
          const finish = (decodedBuf) => {
            resolve({
              status: res.statusCode || 0,
              text: decodedBuf.toString('utf8')
            });
          };
          if (enc === 'gzip') {
            zlib.gunzip(buf, (err, out) => finish(err ? buf : out));
          } else if (enc === 'deflate') {
            zlib.inflate(buf, (err, out) => finish(err ? buf : out));
          } else if (enc === 'br') {
            zlib.brotliDecompress(buf, (err, out) => finish(err ? buf : out));
          } else {
            finish(buf);
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('İstek zaman aşımına uğradı'));
    });
    req.on('error', reject);
  });
}

async function fetchRoomId(username) {
  const livePage = await httpsRequest(`https://www.tiktok.com/@${encodeURIComponent(username)}/live`);
  const roomMatch =
    livePage.text.match(/"roomId"\s*:\s*"(\d+)"/) ||
    livePage.text.match(/room_id=(\d+)/) ||
    livePage.text.match(/"room_id"\s*:\s*"(\d+)"/);

  if (roomMatch && roomMatch[1]) {
    return roomMatch[1];
  }

  const profilePage = await httpsRequest(`https://www.tiktok.com/@${encodeURIComponent(username)}`);
  const profileMatch =
    profilePage.text.match(/"roomId"\s*:\s*"(\d+)"/) ||
    profilePage.text.match(/"room_id"\s*:\s*"(\d+)"/);

  if (profileMatch && profileMatch[1]) {
    return profileMatch[1];
  }

  throw new Error('Canlı yayın odası bulunamadı');
}

function parseMessagesFromObject(obj, out = []) {
  if (!obj || typeof obj !== 'object') return out;
  if (Array.isArray(obj)) {
    for (const item of obj) {
      parseMessagesFromObject(item, out);
    }
    return out;
  }

  const possibleComment =
    typeof obj.content === 'string'
      ? obj.content
      : typeof obj.comment === 'string'
      ? obj.comment
      : typeof obj.text === 'string'
      ? obj.text
      : null;

  const userObj = obj.user || obj.user_info || obj.sender || {};
  const uid =
    (typeof userObj.unique_id === 'string' && userObj.unique_id) ||
    (typeof userObj.id !== 'undefined' && String(userObj.id)) ||
    (typeof obj.user_id !== 'undefined' && String(obj.user_id)) ||
    '';

  if (possibleComment && uid) {
    const msgId = String(obj.msg_id || obj.id || obj.create_time || '');
    out.push({ msgId, uid, comment: possibleComment });
  }

  for (const key of Object.keys(obj)) {
    if (obj[key] && typeof obj[key] === 'object') {
      parseMessagesFromObject(obj[key], out);
    }
  }
  return out;
}

async function pollComments(roomId) {
  const endpoints = [
    `https://webcast.tiktok.com/webcast/chat/list/?room_id=${encodeURIComponent(roomId)}&count=30`,
    `https://webcast.tiktok.com/webcast/im/fetch/?room_id=${encodeURIComponent(roomId)}&cursor=0`,
    `https://webcast16-normal-useast5.tiktokv.us/webcast/chat/list/?room_id=${encodeURIComponent(roomId)}&count=30`
  ];

  for (const url of endpoints) {
    try {
      const resp = await httpsRequest(url);
      console.log('POLL_STATUS:', resp.status, 'URL_TYPE:', url.includes('/im/fetch') ? 'IM' : 'CHAT');
      if (resp.status >= 200 && resp.status < 300) {
        try {
          const data = JSON.parse(resp.text);
          const extracted = parseMessagesFromObject(data, []);
          console.log('EXTRACTED_COUNT:', extracted.length);

          for (const item of extracted) {
            const dedupKey = `${item.msgId}|${item.uid}|${item.comment}`;
            if (!seenCommentIds.has(dedupKey)) {
              seenCommentIds.add(dedupKey);
              if (seenCommentIds.size > 5000) {
                seenCommentIds.clear();
              }
              console.log('CHAT_MSG:', item.uid, '->', item.comment);
              handleCommentVote(item.uid, item.comment);
            }
          }
        } catch (parseErr) {
          console.log('NON_JSON_LEN:', resp.text.length);
        }
      }
    } catch (e) {
      console.log('POLL_ERR:', e.message);
    }
  }
}

function stopPolling() {
  if (currentPollTimer) {
    clearInterval(currentPollTimer);
    currentPollTimer = null;
  }
}

async function connectToTikTok(username) {
  const cleanUser = String(username || '').replace(/^@/, '').trim();
  if (!cleanUser) {
    return { ok: false, error: 'İstifadəçi adı boşdur' };
  }

  stopPolling();
  activeRoomId = '';
  seenCommentIds.clear();
  connectedUser = cleanUser;

  try {
    const roomId = await fetchRoomId(cleanUser);
    activeRoomId = roomId;

    await pollComments(roomId);
    currentPollTimer = setInterval(() => {
      pollComments(roomId).catch(() => {});
    }, 2000);

    const msg = `CANLI QOŞULDU: @${cleanUser} (Otaq: ${roomId})`;
    broadcast({ type: 'status', connected: true, text: msg });
    return { ok: true, message: msg };
  } catch (err) {
    const reason = (err && err.message) || 'Bağlantı xətası';
    const errMsg = `Qoşulmadı (@${cleanUser}): ${reason}`;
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
      connected: Boolean(activeRoomId),
      text: activeRoomId
        ? `CANLI QOŞULDU: @${connectedUser} (Otaq: ${activeRoomId})`
        : `Gözlənilir: @${connectedUser}`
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
