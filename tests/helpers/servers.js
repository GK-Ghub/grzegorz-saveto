'use strict';

const http = require('http');
const { spawn } = require('child_process');
const path = require('path');

// A tiny deterministic download server for tests.
function createMockDownloadServer() {
  const buf = Buffer.alloc(512 * 1024, 0x5a); // 512 KB "file.mkv"
  const slowBuf = Buffer.alloc(1024 * 1024, 0x6b); // 1 MB "slow.mkv"

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');

    if (u.pathname === '/redirect.mkv') {
      res.writeHead(302, { Location: '/file.mkv' });
      res.end();
      return;
    }

    if (u.pathname === '/file.mkv') {
      handleRange(req, res, buf, 'video/x-matroska');
      return;
    }

    if (u.pathname === '/slow.mkv') {
      // No Range support + slow chunks so tests can catch "downloading" state.
      res.writeHead(200, {
        'Content-Type': 'video/x-matroska',
        'Content-Length': slowBuf.length,
      });
      let i = 0;
      const step = 64 * 1024;
      const timer = setInterval(() => {
        if (i >= slowBuf.length) {
          clearInterval(timer);
          res.end();
          return;
        }
        res.write(slowBuf.slice(i, i + step));
        i += step;
      }, 250);
      req.on('close', () => clearInterval(timer));
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });

  return server;
}

function handleRange(req, res, buf, contentType) {
  const range = req.headers.range;
  if (range) {
    const m = /bytes=(\d+)-(\d*)/.exec(range);
    const start = parseInt(m[1], 10);
    const end = m[2] ? Math.min(parseInt(m[2], 10), buf.length - 1) : buf.length - 1;
    res.writeHead(206, {
      'Content-Type': contentType,
      'Content-Range': `bytes ${start}-${end}/${buf.length}`,
      'Content-Length': end - start + 1,
    });
    res.end(buf.slice(start, end + 1));
  } else {
    res.writeHead(200, { 'Content-Type': contentType, 'Content-Length': buf.length });
    res.end(buf);
  }
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

function startApp({ port, dataDir }) {
  const proc = spawn(process.execPath, ['server.js'], {
    cwd: path.resolve(__dirname, '..', '..'),
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, NODE_ENV: 'production' },
    stdio: 'ignore',
  });
  return proc;
}

async function waitFor(url, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('Timed out waiting for ' + url);
}

function createMockLLMServer() {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && u.pathname === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }] }));
      return;
    }
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      let content = 'movie';
      try {
        const j = JSON.parse(body || '{}');
        const msgs = (j.messages || []).filter((m) => m.role === 'user').map((m) => m.content).join('\n');
        if (/Reply with exactly one word: OK/i.test(msgs)) content = 'OK';
        else if (/Kids/i.test(msgs)) content = 'kids';
        else if (/S\d|E\d|x\d/i.test(msgs)) content = 'series';
      } catch {}
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
  });
  return server;
}

module.exports = { createMockDownloadServer, createMockLLMServer, listen, startApp, waitFor };
