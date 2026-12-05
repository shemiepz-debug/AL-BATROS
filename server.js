const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const WWW_DIR = path.join(__dirname, 'www');
const DATA_DIR = path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'albatros_state.json');

fs.mkdirSync(WWW_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });

let currentState = null;
if (fs.existsSync(STATE_FILE)) {
  try {
    currentState = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch (e) {
    currentState = null;
  }
}

const clients = new Set();

function broadcastState(payload) {
  const msg = `data: ${JSON.stringify({ payload, updatedAt: new Date().toISOString() })}\n\n`;
  for (const res of clients) {
    try {
      res.write(msg);
    } catch (e) {
      clients.delete(res);
    }
  }
}

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];

  // Server-Sent Events (SSE) for real-time updates across app & website
  if (urlPath === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*'
    });
    res.write(': connected\n\n');
    if (currentState) {
      res.write(`data: ${JSON.stringify({ payload: currentState, updatedAt: new Date().toISOString() })}\n\n`);
    }
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }

  // REST state read/write endpoints
  if (urlPath === '/api/state' || urlPath === '/api/collections/albatros_state/records/main') {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PATCH, PUT, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization'
      });
      res.end();
      return;
    }

    if (req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*'
      });
      res.end(JSON.stringify({ id: 'main', payload: currentState }));
      return;
    }

    if (req.method === 'POST' || req.method === 'PATCH' || req.method === 'PUT') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        try {
          const parsed = JSON.parse(body || '{}');
          currentState = parsed.payload !== undefined ? parsed.payload : parsed;
          fs.writeFileSync(STATE_FILE, JSON.stringify(currentState, null, 2), 'utf8');
          broadcastState(currentState);
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*'
          });
          res.end(JSON.stringify({ ok: true, id: 'main' }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid JSON' }));
        }
      });
      return;
    }
  }

  // Serve static files from /app/www (defaulting to /app/www/index.html)
  const filePath = path.join(WWW_DIR, urlPath === '/' ? 'index.html' : path.basename(urlPath));
  const targetFile = fs.existsSync(filePath) && fs.statSync(filePath).isFile()
    ? filePath
    : path.join(WWW_DIR, 'index.html');

  if (fs.existsSync(targetFile)) {
    const ext = path.extname(targetFile).toLowerCase();
    const contentType = ext === '.html' ? 'text/html; charset=utf-8' : 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': contentType });
    fs.createReadStream(targetFile).pipe(res);
  } else {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('index.html not found');
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Al-Batros server running on port ${PORT}`);
});
