const express = require('express');
const path = require('path');
const { exec } = require('child_process');
const DownloadManager = require('./downloader');
const Logger = require('./logger');
const { testConnection, listModels } = require('./llm');

const PORT = process.env.PORT || 8787;
const DATA_DIR = process.env.DATA_DIR || __dirname;
const DOWNLOAD_DIR = path.join(DATA_DIR, 'downloads');
const STATE_FILE = path.join(DATA_DIR, 'tasks.json');
const LOG_FILE = path.join(DATA_DIR, 'saveto.log');

// Ensure data/downloads folders exist
require('fs').mkdirSync(DATA_DIR, { recursive: true });
require('fs').mkdirSync(DOWNLOAD_DIR, { recursive: true });

const logger = new Logger(LOG_FILE);

const manager = new DownloadManager({
  downloadDir: DOWNLOAD_DIR,
  stateFile: STATE_FILE,
  maxConcurrent: 1,
  connectionsPerFile: 1,
  logger,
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

// --- Logs ---
app.get('/api/logs', async (req, res) => {
  const lines = Math.min(parseInt(req.query.lines, 10) || 200, 500);
  res.json({ lines: await logger.readTail(lines) });
});

// --- Add download ---
app.post('/api/download', (req, res) => {
  const { url, filename, streams } = req.body || {};
  if (!url) return res.status(400).json({ error: 'url is required' });
  try {
    const task = manager.addTask(url, { filename, streams });
    logger.info(`Download request: "${task.filename}" url=${url} streams=${task.streams}`);
    res.json({ ok: true, task: manager.serialize(task) });
  } catch (err) {
    logger.error(`Download request failed: ${err.message}`);
    res.status(400).json({ error: err.message });
  }
});

// --- Task controls ---
app.post('/api/tasks/:id/pause', (req, res) => {
  logger.info(`Task ${req.params.id}: pause requested`);
  manager.pauseTask(req.params.id);
  res.json({ ok: true });
});

app.post('/api/tasks/:id/resume', (req, res) => {
  logger.info(`Task ${req.params.id}: resume requested`);
  manager.resumeTask(req.params.id);
  res.json({ ok: true });
});

app.post('/api/tasks/:id/stop', (req, res) => {
  logger.info(`Task ${req.params.id}: stop requested`);
  manager.stopTask(req.params.id);
  res.json({ ok: true });
});

app.delete('/api/tasks/:id', async (req, res) => {
  const deleteFile = req.body?.deleteFile === true || req.query.deleteFile === '1';
  logger.info(`Task ${req.params.id}: remove requested (deleteFile=${deleteFile})`);
  await manager.removeTask(req.params.id, deleteFile);
  res.json({ ok: true });
});

// --- Global controls ---
app.post('/api/pause-all', (req, res) => {
  logger.info('Pause all requested');
  manager.pauseAll();
  res.json({ ok: true });
});

app.post('/api/resume-all', (req, res) => {
  logger.info('Resume all requested');
  manager.resumeAll();
  res.json({ ok: true });
});

app.post('/api/clear-finished', (req, res) => {
  logger.info('Clear finished list requested (files kept)');
  manager.clearFinished();
  res.json({ ok: true });
});

// --- Settings ---
app.post('/api/settings', (req, res) => {
  const safe = { ...(req.body || {}) };
  if (safe.llmApiKey) safe.llmApiKey = '***';
  if (safe.plexToken) safe.plexToken = '***';
  logger.info(`Settings update: ${JSON.stringify(safe)}`);
  manager.setSettings(req.body || {});
  res.json({ ok: true, settings: manager.getSettings() });
});

// --- LLM connection test ---
app.post('/api/llm/test', async (req, res) => {
  const settings = { ...manager.getSettings(), ...(req.body || {}) };
  try {
    const reply = await testConnection(settings);
    logger.info(`LLM connection test OK (${settings.llmModel} @ ${settings.llmBaseUrl})`);
    res.json({ ok: true, reply });
  } catch (err) {
    logger.warn(`LLM connection test failed: ${err.message}`);
    res.json({ ok: false, error: err.message });
  }
});

// --- List models from the LLM provider ---
app.post('/api/llm/models', async (req, res) => {
  const settings = { ...manager.getSettings(), ...(req.body || {}) };
  try {
    const models = await listModels(settings);
    res.json({ ok: true, models });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// --- Set category for a task ---
app.post('/api/tasks/:id/category', (req, res) => {
  const { category } = req.body || {};
  if (![null, 'movies', 'kids', 'shows'].includes(category)) {
    return res.status(400).json({ error: 'invalid category' });
  }
  manager.setCategory(req.params.id, category);
  res.json({ ok: true });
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
    logger.info(`SaveTo started on port ${PORT}, data dir ${DATA_DIR}`);
  });
});
