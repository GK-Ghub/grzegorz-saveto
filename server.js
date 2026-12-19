const express = require('express');
const path = require('path');
const { exec } = require('child_process');
const DownloadManager = require('./downloader');

const PORT = process.env.PORT || 8787;
const DATA_DIR = process.env.DATA_DIR || __dirname;
const DOWNLOAD_DIR = path.join(DATA_DIR, 'downloads');
const STATE_FILE = path.join(DATA_DIR, 'tasks.json');

// Ensure data/downloads folders exist
require('fs').mkdirSync(DATA_DIR, { recursive: true });
require('fs').mkdirSync(DOWNLOAD_DIR, { recursive: true });

const manager = new DownloadManager({
  downloadDir: DOWNLOAD_DIR,
  stateFile: STATE_FILE,
  maxConcurrent: 1,
  connectionsPerFile: 1,
});

const app = express();
app.use(express.json());

// CORS — allow the IPTV app (or any local tool) to send requests
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// Static UI
app.use(express.static(path.join(__dirname, 'public')));

// --- State ---
app.get('/api/state', (req, res) => {
  res.json(manager.getState());
});

// --- Add download ---
app.post('/api/download', (req, res) => {
  const { url, filename, streams } = req.body || {};
  if (!url) return res.status(400).json({ error: 'url is required' });
  try {
    const task = manager.addTask(url, { filename, streams });
    res.json({ ok: true, task: manager.serialize(task) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// --- Task controls ---
app.post('/api/tasks/:id/pause', (req, res) => {
  manager.pauseTask(req.params.id);
  res.json({ ok: true });
});

app.post('/api/tasks/:id/resume', (req, res) => {
  manager.resumeTask(req.params.id);
  res.json({ ok: true });
});

app.post('/api/tasks/:id/stop', (req, res) => {
  manager.stopTask(req.params.id);
  res.json({ ok: true });
});

app.delete('/api/tasks/:id', async (req, res) => {
  const deleteFile = req.body?.deleteFile === true || req.query.deleteFile === '1';
  await manager.removeTask(req.params.id, deleteFile);
  res.json({ ok: true });
});

// --- Global controls ---
app.post('/api/pause-all', (req, res) => {
  manager.pauseAll();
  res.json({ ok: true });
});

app.post('/api/resume-all', (req, res) => {
  manager.resumeAll();
  res.json({ ok: true });
});

app.post('/api/clear-finished', (req, res) => {
  manager.clearFinished();
  res.json({ ok: true });
});

// --- Settings ---
app.post('/api/settings', (req, res) => {
  manager.setSettings(req.body || {});
  res.json({ ok: true, settings: manager.getSettings() });
});

// --- Open downloads folder (Windows) ---
app.post('/api/open-folder', (req, res) => {
  const doneDir = path.join(DOWNLOAD_DIR, 'done');
  require('fs').mkdirSync(doneDir, { recursive: true });
  if (process.platform === 'win32') {
    exec(`explorer "${doneDir}"`, () => {});
  }
  res.json({ ok: true });
});

manager.init().then(() => {
  app.listen(PORT, () => {
    console.log('========================================');
    console.log('  SaveTo downloader running');
    console.log(`  http://localhost:${PORT}`);
    console.log(`  Saving to: ${DOWNLOAD_DIR}`);
    console.log('========================================');
  });
});
