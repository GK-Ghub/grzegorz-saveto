const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { targetPathFor, parseSeries } = require('./media');
const { classifyMedia } = require('./llm');

function genId() {
  return 't_' + Date.now().toString(36) + '_' + crypto.randomBytes(3).toString('hex');
}

function sanitizeFilename(name) {
  return (
    (name || 'download')
      .replace(/[\\/:*?"<>|]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200) || 'download'
  );
}

function extFromUrl(url) {
  try {
    let base = path.basename(new URL(url).pathname);
    try {
      base = decodeURIComponent(base);
    } catch {}
    const ext = path.extname(base);
    if (ext && /^\.[A-Za-z0-9]{1,10}$/.test(ext)) return ext.toLowerCase();
    return '';
  } catch {
    return '';
  }
}

function ensureExtension(filename, url) {
  const ext = extFromUrl(url);
  if (!ext) return filename;
  if (path.extname(filename)) return filename;
  return filename + ext;
}

async function pathExists(p) {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

async function moveFile(src, dst) {
  if (!src || src === dst) return;
  if (!(await pathExists(src))) return;
  if (await pathExists(dst)) {
    await fsp.unlink(src).catch(() => {});
    return;
  }
  try {
    await fsp.rename(src, dst);
  } catch {
    await fsp.copyFile(src, dst);
    await fsp.unlink(src).catch(() => {});
  }
  return dst;
}

function fmtBytes(n) {
  if (n == null || isNaN(n) || n === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(n) / Math.log(1024));
  return (n / Math.pow(1024, i)).toFixed(i ? 1 : 0) + ' ' + units[i];
}

/**
 * Probe the server for total size and Range support using a single
 * `Range: bytes=0-0` request (returns 206 + Content-Range when supported).
 */
function isRedirect(code) {
  return code === 301 || code === 302 || code === 303 || code === 307 || code === 308;
}

function resolveRedirect(location, baseUrl) {
  try {
    return new URL(location, baseUrl).toString();
  } catch {
    return location;
  }
}

function probe(url) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (result) => {
      if (!settled) {
        settled = true;
        resolve(result);
      }
    };

    const attempt = (u, redirects) => {
      const mod = u.startsWith('https') ? https : http;
      const headers = {
        'User-Agent': 'VLC/3.0.20 LibVLC/3.0.20',
        'Accept-Encoding': 'identity',
        Range: 'bytes=0-0',
      };

      const req = mod.get(u, { headers, timeout: 15000 }, (res) => {
        if (isRedirect(res.statusCode) && res.headers.location && redirects < 5) {
          res.resume();
          return attempt(resolveRedirect(res.headers.location, u), redirects + 1);
        }
        if (res.statusCode === 206) {
          const m = (res.headers['content-range'] || '').match(/\/(\d+)$/);
          res.resume();
          done({ total: m ? parseInt(m[1], 10) : 0, supportsRange: true });
        } else if (res.statusCode === 200) {
          const len = parseInt(res.headers['content-length'], 10) || 0;
          req.destroy(); // don't download the full body just to probe
          done({ total: len, supportsRange: false });
        } else {
          res.resume();
          done({ total: 0, supportsRange: false });
        }
      });

      req.on('timeout', () => {
        req.destroy();
        done({ total: 0, supportsRange: false });
      });
      req.on('error', () => done({ total: 0, supportsRange: false }));
    };

    attempt(url, 0);
  });
}

class Segment {
  constructor(manager, task, index, startOffset, endOffset) {
    this.manager = manager;
    this.task = task;
    this.index = index;
    this.startOffset = startOffset;
    this.endOffset = endOffset; // inclusive, or null for single-stream/unknown
    this.status = 'idle'; // idle | downloading | done | error
    this.bytes = 0;
    this.speed = 0;
    this.req = null;
    this.ws = null;
    this.retries = 0;
    this._timer = null;
    this._lastBytes = 0;
    this._lastTime = Date.now();
    this._windowStart = Date.now();
    this._windowBytes = 0;
    this._throttleTimer = null;
    this.res = null;
    this._pausedForThrottle = false;
    this._pausedForBackpressure = false;
    this._flowPaused = false;
  }

  get partPath() {
    const base = path.join(this.manager.inProgressDir, this.task.filename);
    return this.task.streams > 1 ? `${base}.part${this.index}` : `${base}.part`;
  }

  get length() {
    return this.endOffset == null ? null : this.endOffset - this.startOffset + 1;
  }

  async start() {
    this._timer = setInterval(() => this._tick(), 1000);
    try {
      let size = 0;
      try {
        size = (await fsp.stat(this.partPath)).size;
      } catch {}
      this.bytes = size;

      const len = this.length;
      if (len != null && this.bytes >= len) {
        this.status = 'done';
        this._stopTicker();
        this.manager._onSegmentDone(this.task, this);
        return;
      }
      this._open(this.startOffset + this.bytes, this.endOffset);
    } catch (err) {
      this._fail(err);
    }
  }

  _tick() {
    const now = Date.now();
    const dt = (now - this._lastTime) / 1000;
    if (dt > 0) {
      this.speed = (this.bytes - this._lastBytes) / dt;
      this._lastBytes = this.bytes;
      this._lastTime = now;
    }
  }

  _stopTicker() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  _effectiveRateLimit() {
    const m = this.manager;
    if (m.mode === 'mimic' && this.bytes >= (m.mimicBurst || 0)) {
      return m.mimicRate || 0;
    }
    return 0;
  }

  _updateFlow() {
    if (!this.res || this.status !== 'downloading') return;
    const wantPause = this._pausedForThrottle || this._pausedForBackpressure;
    if (wantPause && !this._flowPaused) {
      this._flowPaused = true;
      this.res.pause();
    } else if (!wantPause && this._flowPaused) {
      this._flowPaused = false;
      this.res.resume();
    }
  }

  _open(rangeStart, rangeEnd) {
    this._issueRequest(this.task.url, rangeStart, rangeEnd, 0);
  }

  _issueRequest(url, rangeStart, rangeEnd, redirects) {
    const mod = url.startsWith('https') ? https : http;
    const headers = { 'User-Agent': 'VLC/3.0.20 LibVLC/3.0.20', 'Accept-Encoding': 'identity' };
    const resume = rangeStart > 0 || rangeEnd != null;
    if (resume) headers['Range'] = `bytes=${rangeStart}-${rangeEnd != null ? rangeEnd : ''}`;

    const req = mod.get(url, { headers }, (res) => {
      // Follow redirects (e.g. 302 to a CDN / signed URL)
      if (isRedirect(res.statusCode) && res.headers.location && redirects < 5) {
        res.resume();
        this.req = null;
        this.manager._log('info', `${this.task.filename}: HTTP ${res.statusCode} redirect -> ${res.headers.location}`);
        this._issueRequest(resolveRedirect(res.headers.location, url), rangeStart, rangeEnd, redirects + 1);
        return;
      }

      if (res.statusCode === 416) {
        this.manager._log('info', `${this.task.filename}: HTTP 416 (already complete), finalizing`);
        this._done();
        return;
      }
      if (res.statusCode !== 206 && res.statusCode !== 200) {
        this.manager._log('warn', `${this.task.filename}: HTTP ${res.statusCode} from ${url}`);
        this._fail(new Error(`HTTP ${res.statusCode}`));
        return;
      }

      // Update total size when available
      if (res.statusCode === 206) {
        const m = (res.headers['content-range'] || '').match(/\/(\d+)$/);
        if (m && !this.task.totalBytes) {
          this.task.totalBytes = parseInt(m[1], 10);
          this.manager._persist();
        }
      } else if (res.statusCode === 200) {
        const len = parseInt(res.headers['content-length'], 10);
        if (len > 0 && !this.task.totalBytes) {
          this.task.totalBytes = len;
          this.manager._persist();
        }
        if (resume) this.bytes = 0; // server ignored Range, restart segment
      }

      const flags = res.statusCode === 200 && resume ? 'w' : 'a';
      this.ws = fs.createWriteStream(this.partPath, { flags });
      this.status = 'downloading';

      this.manager._log('info', `${this.task.filename}: HTTP ${res.statusCode}${res.headers['content-length'] ? ' content-length=' + res.headers['content-length'] : ''}${this.task.totalBytes ? ' total=' + this.task.totalBytes : ''}${resume ? ' resume-from=' + this.bytes : ''}`);

      this.res = res;

      res.on('data', (chunk) => {
        this.bytes += chunk.length;
        this._windowBytes += chunk.length;

        // Mimic-playback throttling: full speed during the initial burst,
        // then cap to the configured rate to look like real-time viewing.
        const limit = this._effectiveRateLimit();
        if (limit > 0) {
          const elapsed = Date.now() - this._windowStart;
          if (elapsed >= 1000) {
            this._windowStart = Date.now();
            this._windowBytes = 0;
          } else if (this._windowBytes >= limit && !this._pausedForThrottle) {
            this._pausedForThrottle = true;
            const delay = 1000 - elapsed;
            clearTimeout(this._throttleTimer);
            this._throttleTimer = setTimeout(() => {
              this._pausedForThrottle = false;
              this._windowStart = Date.now();
              this._windowBytes = 0;
              this._updateFlow();
            }, delay);
          }
        }

        // Backpressure from the file writer.
        if (this.ws) {
          const ok = this.ws.write(chunk);
          if (!ok && !this._pausedForBackpressure) {
            this._pausedForBackpressure = true;
            this.ws.once('drain', () => {
              this._pausedForBackpressure = false;
              this._updateFlow();
            });
          }
        }

        this._updateFlow();
      });
      res.on('end', () => {
        const ws = this.ws;
        if (ws) ws.end(() => this._done());
        else this._done();
      });
      res.on('error', (err) => this._fail(err));
    });

    this.req = req;
    req.setTimeout(60000, () => {
      this.manager._log('warn', `${this.task.filename}: no data for 60s, aborting`);
      req.destroy(new Error('idle timeout (60s)'));
    });
    req.on('error', (err) => this._fail(err));
  }

  _done() {
    if (this.status === 'done' || this.status === 'paused') return;
    this.status = 'done';
    this._stopTicker();
    this._cleanup();
    this.manager._onSegmentDone(this.task, this);
  }

  _fail(err) {
    if (this.status === 'paused') return;
    if (this.task.status !== 'downloading') return;
    this._cleanup();
    const msg = (err && err.message) || String(err);
    if (this.retries < 3) {
      this.retries++;
      this.manager._log('warn', `${this.task.filename}: segment ${this.index} failed (${msg}), retry ${this.retries}/3`);
      const delay = 1000 * this.retries;
      setTimeout(() => {
        if (this.task.status === 'downloading') this.start().catch(() => {});
      }, delay);
    } else {
      this.status = 'error';
      this._stopTicker();
      this.manager._onSegmentError(this.task, this, err);
    }
  }

  pause() {
    if (this.status === 'paused') return;
    this.status = 'paused';
    this._stopTicker();
    this._cleanup();
  }

  _cleanup() {
    if (this.req) {
      try {
        this.req.destroy();
      } catch {}
      this.req = null;
    }
    if (this.ws) {
      try {
        this.ws.end();
      } catch {}
      this.ws = null;
    }
    if (this._throttleTimer) {
      clearTimeout(this._throttleTimer);
      this._throttleTimer = null;
    }
    this.res = null;
    this._pausedForThrottle = false;
    this._pausedForBackpressure = false;
    this._flowPaused = false;
  }
}

class DownloadManager extends EventEmitter {
  constructor({
    downloadDir,
    stateFile,
    maxConcurrent = 1,
    connectionsPerFile = 1,
    mode = 'mimic',
    mimicRate = 409600,
    mimicBurst = 20971520,
    scheduleEnabled = false,
    scheduleStart = '23:00',
    scheduleEnd = '07:00',
    logger = null,
    llmBaseUrl = '',
    llmApiKey = '',
    llmModel = 'deepseek-chat',
    plexUrl = '',
    plexToken = '',
  }) {
    super();
    this.downloadDir = downloadDir;
    this.doneDir = path.join(downloadDir, 'done');
    this.inProgressDir = path.join(downloadDir, 'in_progress');
    this.stateFile = stateFile;
    this.logger = logger || { info() {}, warn() {}, error() {} };
    this.llmBaseUrl = llmBaseUrl;
    this.llmApiKey = llmApiKey;
    this.llmModel = llmModel;
    this.plexUrl = plexUrl;
    this.plexToken = plexToken;
    this.maxConcurrent = maxConcurrent;
    this.connectionsPerFile = connectionsPerFile;
    this.mode = mode;
    this.mimicRate = mimicRate;
    this.mimicBurst = mimicBurst;
    this.scheduleEnabled = scheduleEnabled;
    this.scheduleStart = scheduleStart;
    this.scheduleEnd = scheduleEnd;
    this.tasks = new Map();
    this._saveTimer = null;
    this._scheduleTimer = null;
    this._progressTimer = null;
    this._progressLogTimer = null;
  }

  _log(level, msg) {
    if (this.logger && this.logger[level]) this.logger[level](msg);
  }

  async init() {
    let savedTasks = [];
    try {
      const raw = await fsp.readFile(this.stateFile, 'utf8');
      const saved = JSON.parse(raw);
      if (saved.settings) {
        this.maxConcurrent = saved.settings.maxConcurrent || 1;
        this.connectionsPerFile = saved.settings.connectionsPerFile || 1;
        this.mode = saved.settings.mode || this.mode;
        this.mimicRate = saved.settings.mimicRate ?? this.mimicRate;
        this.mimicBurst = saved.settings.mimicBurst ?? this.mimicBurst;
        this.scheduleEnabled = !!saved.settings.scheduleEnabled;
        this.scheduleStart = saved.settings.scheduleStart || this.scheduleStart;
        this.scheduleEnd = saved.settings.scheduleEnd || this.scheduleEnd;
        this.llmBaseUrl = saved.settings.llmBaseUrl || '';
        this.llmApiKey = saved.settings.llmApiKey || '';
        this.llmModel = saved.settings.llmModel || 'deepseek-chat';
        this.plexUrl = saved.settings.plexUrl || '';
        this.plexToken = saved.settings.plexToken || '';
      }
      savedTasks = saved.tasks || [];
    } catch {}

    await this._ensureDirs();

    for (const t of savedTasks) {
      if (t.status === 'downloading') t.status = 'queued';
      t.segments = [];
      t.speed = 0;
      this.tasks.set(t.id, t);
    }

    await this._migrateTasks();

    for (const t of this.tasks.values()) {
      if (t.status === 'finished') {
        if (t.totalBytes) t.downloadedBytes = t.totalBytes;
      } else {
        await this._restoreProgress(t);
      }
    }

    this._persist();
    this.schedule();
    this._startScheduleTimer();
    this._startProgressTimer();
    this._startProgressLogTimer();
    this._log('info', `Loaded ${this.tasks.size} task(s); schedule ${this.scheduleEnabled ? `ON (${this.scheduleStart}-${this.scheduleEnd})` : 'OFF'}; mode ${this.mode}; maxConcurrent ${this.maxConcurrent}; connectionsPerFile ${this.connectionsPerFile}`);

    // Sort already-finished files into Movies/Kids/Shows in the background.
    this._categorizeFinished().catch((e) => this._log('error', `Category migration failed: ${e.message}`));
  }

  async _ensureDirs() {
    await fsp.mkdir(this.doneDir, { recursive: true });
    await fsp.mkdir(this.inProgressDir, { recursive: true });
    await fsp.mkdir(path.join(this.doneDir, 'Movies'), { recursive: true });
    await fsp.mkdir(path.join(this.doneDir, 'Kids'), { recursive: true });
    await fsp.mkdir(path.join(this.doneDir, 'Shows'), { recursive: true });
  }

  _startProgressTimer() {
    if (this._progressTimer) return;
    this._progressTimer = setInterval(() => this._persist(), 5000);
    if (this._progressTimer.unref) this._progressTimer.unref();
  }

  _startProgressLogTimer() {
    if (this._progressLogTimer) return;
    this._progressLogTimer = setInterval(() => this._logProgress(), 30000);
    if (this._progressLogTimer.unref) this._progressLogTimer.unref();
  }

  _logProgress() {
    for (const t of this.tasks.values()) {
      if (t.status !== 'downloading' || !t.segments || !t.segments.length) continue;
      const bytes = t.segments.reduce((a, s) => a + (s.bytes || 0), 0);
      const speed = t.segments.reduce((a, s) => a + (s.speed || 0), 0);
      const total = t.totalBytes;
      const pct = total ? Math.round((bytes / total) * 1000) / 10 : null;
      this._log('info', `${t.filename}: ${fmtBytes(bytes)}${total ? '/' + fmtBytes(total) : ''}${pct != null ? ' (' + pct + '%)' : ''}${speed > 0 ? ' @ ' + fmtBytes(speed) + '/s' : ''}`);
    }
  }

  async _migrateTasks() {
    for (const task of this.tasks.values()) {
      const newName = ensureExtension(task.filename, task.url);
      const newFinal = path.join(this.doneDir, newName);
      const oldName = path.basename(task.finalPath || task.filename);
      const oldFinal = task.finalPath || path.join(this.downloadDir, oldName);

      if (task.status === 'finished') {
        await this._migrateFinishedFile(oldName, oldFinal, newName, newFinal);
      } else {
        await this._migratePartFiles(task, oldName, oldFinal, newName);
      }

      task.filename = newName;
      task.finalPath = newFinal;
    }
  }

  async _migrateFinishedFile(oldName, oldFinal, newName, newFinal) {
    const candidates = [
      oldFinal,
      path.join(this.downloadDir, oldName),
      path.join(this.downloadDir, newName),
      path.join(this.doneDir, oldName),
    ];
    const seen = new Set();
    let moved = false;
    for (const src of candidates) {
      if (!src || src === newFinal || seen.has(src)) continue;
      seen.add(src);
      if (!(await pathExists(src))) continue;
      if (!moved) {
        const dst = await moveFile(src, newFinal);
        if (dst) this._log('info', `Migration: ${src} -> ${dst}`);
        moved = true;
      } else {
        await fsp.unlink(src).catch(() => {});
      }
    }
  }

  async _migratePartFiles(task, oldName, oldFinal, newName) {
    const suffixes = task.streams > 1
      ? Array.from({ length: task.streams }, (_, i) => `.part${i}`)
      : ['.part'];
    const newBase = path.join(this.inProgressDir, newName);

    for (const suffix of suffixes) {
      const candidates = [
        `${oldFinal}${suffix}`,
        path.join(this.downloadDir, `${oldName}${suffix}`),
        path.join(this.downloadDir, `${newName}${suffix}`),
        path.join(this.inProgressDir, `${oldName}${suffix}`),
      ];
      const seen = new Set();
      let moved = false;
      for (const src of candidates) {
        if (!src || src === `${newBase}${suffix}` || seen.has(src)) continue;
        seen.add(src);
        if (!(await pathExists(src))) continue;
        if (!moved) {
          const dst = await moveFile(src, `${newBase}${suffix}`);
          if (dst) this._log('info', `Migration: ${src} -> ${dst}`);
          moved = true;
        } else {
          await fsp.unlink(src).catch(() => {});
        }
      }
    }
  }

  async _restoreProgress(task) {
    let total = 0;
    const partBase = path.join(this.inProgressDir, task.filename);
    if (task.streams > 1) {
      for (let i = 0; i < task.streams; i++) {
        try {
          total += (await fsp.stat(`${partBase}.part${i}`)).size;
        } catch {}
      }
    } else {
      try {
        total = (await fsp.stat(`${partBase}.part`)).size;
      } catch {}
    }
    task.downloadedBytes = total;
  }

  async _resolveCategory(task) {
    if (task.category) return task.category;
    if (this.llmBaseUrl && this.llmApiKey) {
      try {
        const cat = await classifyMedia(this.getSettings(), task.filename);
        this._log('info', `AI classified "${task.filename}" -> ${cat}`);
        return cat;
      } catch (err) {
        this._log('warn', `AI classification failed for "${task.filename}": ${err.message}`);
      }
    }
    // Heuristic fallback without an LLM: series pattern -> shows, otherwise movies.
    return parseSeries(task.filename) ? 'shows' : 'movies';
  }

  async _categorizeFinished() {
    // 1. Categorize tracked finished tasks.
    for (const task of this.tasks.values()) {
      if (task.status !== 'finished') continue;
      if (/[\\/](Movies|Kids|Shows)[\\/]/.test(task.finalPath || '')) continue;
      try {
        const cat = await this._resolveCategory(task);
        const target = targetPathFor(this.doneDir, cat, task.filename);
        if (target !== task.finalPath) {
          await fsp.mkdir(path.dirname(target), { recursive: true });
          const moved = await moveFile(task.finalPath, target);
          if (moved) this._log('info', `Migration: ${task.finalPath} -> ${moved}`);
          task.finalPath = target;
        }
        task.category = cat;
      } catch (err) {
        this._log('warn', `Category migration failed for "${task.filename}": ${err.message}`);
      }
    }

    // 2. Sweep orphan files left directly in done/ (e.g. after "clear finished").
    let entries = [];
    try {
      entries = await fsp.readdir(this.doneDir, { withFileTypes: true });
    } catch {}
    for (const e of entries) {
      if (!e.isFile()) continue;
      const full = path.join(this.doneDir, e.name);
      try {
        const cat = await this._resolveCategory({ filename: e.name, category: null });
        const target = targetPathFor(this.doneDir, cat, e.name);
        if (target === full) continue;
        await fsp.mkdir(path.dirname(target), { recursive: true });
        const moved = await moveFile(full, target);
        if (moved) this._log('info', `Migration (orphan): ${full} -> ${moved}`);
      } catch (err) {
        this._log('warn', `Orphan migration failed for "${e.name}": ${err.message}`);
      }
    }

    this._persist();
  }

  setCategory(id, category) {
    const task = this.tasks.get(id);
    if (!task) return;
    task.category = ['movies', 'kids', 'shows'].includes(category) ? category : null;
    this._log('info', `Task ${id} category -> ${task.category || 'AI decide'}`);
    this._persist();
    this.emit('changed');
  }

  async _rescanPlex() {
    if (!this.plexUrl || !this.plexToken) return;
    const base = this.plexUrl.replace(/\/+$/, '');
    const token = encodeURIComponent(this.plexToken);
    try {
      const res = await fetch(`${base}/library/sections?X-Plex-Token=${token}`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) return;
      const data = await res.json();
      const sections = data.MediaContainer?.Directory || [];
      for (const s of sections) {
        if (s.type === 'movie' || s.type === 'show') {
          fetch(`${base}/library/sections/${s.key}/refresh?X-Plex-Token=${token}`, {
            signal: AbortSignal.timeout(10000),
          }).catch(() => {});
        }
      }
      this._log('info', 'Triggered Plex rescan for movie/show sections');
    } catch (err) {
      this._log('warn', `Plex rescan failed: ${err.message}`);
    }
  }

  getSettings() {
    return {
      maxConcurrent: this.maxConcurrent,
      connectionsPerFile: this.connectionsPerFile,
      mode: this.mode,
      mimicRate: this.mimicRate,
      mimicBurst: this.mimicBurst,
      scheduleEnabled: this.scheduleEnabled,
      scheduleStart: this.scheduleStart,
      scheduleEnd: this.scheduleEnd,
      llmBaseUrl: this.llmBaseUrl,
      llmApiKey: this.llmApiKey,
      llmModel: this.llmModel,
      plexUrl: this.plexUrl,
      plexToken: this.plexToken,
    };
  }

  setSettings(s) {
    if (s.maxConcurrent) this.maxConcurrent = Math.max(1, parseInt(s.maxConcurrent) || 1);
    if (s.connectionsPerFile) this.connectionsPerFile = Math.max(1, parseInt(s.connectionsPerFile) || 1);
    if (s.mode === 'max' || s.mode === 'mimic') this.mode = s.mode;
    if (s.mimicRate != null) this.mimicRate = Math.max(0, parseInt(s.mimicRate) || 0);
    if (s.mimicBurst != null) this.mimicBurst = Math.max(0, parseInt(s.mimicBurst) || 0);
    if (s.scheduleEnabled != null) this.scheduleEnabled = !!s.scheduleEnabled;
    if (s.scheduleStart) this.scheduleStart = s.scheduleStart;
    if (s.scheduleEnd) this.scheduleEnd = s.scheduleEnd;
    if (s.llmBaseUrl != null) this.llmBaseUrl = (s.llmBaseUrl || '').trim();
    if (s.llmApiKey != null) this.llmApiKey = (s.llmApiKey || '').trim();
    if (s.llmModel != null) this.llmModel = (s.llmModel || '').trim() || 'deepseek-chat';
    if (s.plexUrl != null) this.plexUrl = (s.plexUrl || '').trim();
    if (s.plexToken != null) this.plexToken = (s.plexToken || '').trim();
    for (const t of this.tasks.values()) {
      if (t.status !== 'finished') {
        t.mode = this.mode;
        t.mimicRate = this.mimicRate;
        t.mimicBurst = this.mimicBurst;
      }
    }
    this._log('info', `Settings: download hours ${this.scheduleEnabled ? `ON (${this.scheduleStart}-${this.scheduleEnd})` : 'OFF'}; mode ${this.mode}; rate ${this.mimicRate} B/s; burst ${this.mimicBurst} B; maxConcurrent ${this.maxConcurrent}; connectionsPerFile ${this.connectionsPerFile}`);
    this._persist();
    this.emit('changed');
    this.schedule();
    this._enforceSchedule();
  }

  addTask(url, { filename, streams, category } = {}) {
    const id = genId();
    let base = filename;
    if (!base) {
      try {
        base = path.basename(new URL(url).pathname);
      } catch {
        base = 'download';
      }
    }
    base = sanitizeFilename(base);
    base = ensureExtension(base, url);

    const task = {
      id,
      url,
      filename: base,
      status: 'queued',
      totalBytes: 0,
      downloadedBytes: 0,
      speed: 0,
      error: null,
      category: ['movies', 'kids', 'shows'].includes(category) ? category : null,
      streams: Math.max(1, parseInt(streams) || this.connectionsPerFile),
      mode: this.mode,
      mimicRate: this.mimicRate,
      mimicBurst: this.mimicBurst,
      schedulePaused: false,
      segments: [],
      createdAt: Date.now(),
      startedAt: null,
      updatedAt: Date.now(),
      finishedAt: null,
      finalPath: path.join(this.doneDir, base),
      retries: 0,
    };
    this.tasks.set(id, task);
    this._log('info', `Queued "${base}" (${url}) id=${id}`);
    this._persist();
    this.schedule();
    this.emit('changed');
    return task;
  }

  async startTask(task) {
    task.status = 'downloading';
    task.error = null;
    task.startedAt = task.startedAt || Date.now();
    task.updatedAt = Date.now();

    let streams = task.streams;

    this._log('info', `Start "${task.filename}" streams=${streams} mode=${task.mode || this.mode}`);

    if (streams > 1) {
      const { total, supportsRange } = await probe(task.url);
      if (total > 0 && supportsRange) {
        task.totalBytes = total;
      } else {
        // Server can't provide ranges — fall back to a single connection
        streams = 1;
        task.streams = 1;
      }
    }

    if (streams === 1) {
      const seg = new Segment(this, task, 0, 0, null);
      task.segments = [seg];
      seg.start().catch(() => {});
    } else {
      const total = task.totalBytes;
      const chunk = Math.ceil(total / streams);
      const segs = [];
      for (let i = 0; i < streams; i++) {
        const start = i * chunk;
        const end = Math.min(start + chunk - 1, total - 1);
        if (start > end) break;
        segs.push(new Segment(this, task, i, start, end));
      }
      task.segments = segs;
      segs.forEach((s) => s.start().catch(() => {}));
    }

    this._persist();
    this.emit('changed');
  }

  _parseTime(s) {
    const parts = String(s || '0:00').split(':');
    return (parseInt(parts[0], 10) || 0) * 60 + (parseInt(parts[1], 10) || 0);
  }

  _inScheduleWindow() {
    if (!this.scheduleEnabled) return true;
    const now = new Date();
    const cur = now.getHours() * 60 + now.getMinutes();
    const start = this._parseTime(this.scheduleStart);
    const end = this._parseTime(this.scheduleEnd);
    if (start === end) return true;
    if (start < end) return cur >= start && cur < end;
    return cur >= start || cur < end; // overnight window
  }

  _enforceSchedule() {
    const inWindow = this._inScheduleWindow();
    let changed = false;
    let pausedCount = 0;
    let resumedCount = 0;
    if (!inWindow) {
      for (const t of this.tasks.values()) {
        if (t.status === 'downloading') {
          t.segments.forEach((s) => s.pause());
          t.downloadedBytes = t.segments.reduce((a, s) => a + s.bytes, 0);
          t.status = 'paused';
          t.schedulePaused = true;
          t.updatedAt = Date.now();
          changed = true;
          pausedCount++;
        }
      }
      if (pausedCount) this._log('info', `Download hours: outside window (${this.scheduleStart}-${this.scheduleEnd}), pausing ${pausedCount} download(s)`);
    } else {
      for (const t of this.tasks.values()) {
        if (t.schedulePaused && t.status === 'paused') {
          t.status = 'queued';
          t.schedulePaused = false;
          changed = true;
          resumedCount++;
        }
      }
      if (resumedCount) this._log('info', `Download hours: inside window, resuming ${resumedCount} download(s)`);
    }
    if (changed) {
      this._persist();
      this.emit('changed');
      if (inWindow) this.schedule();
    }
  }

  _startScheduleTimer() {
    if (this._scheduleTimer) return;
    this._scheduleTimer = setInterval(() => {
      this._enforceSchedule();
    }, 15000);
    if (this._scheduleTimer.unref) this._scheduleTimer.unref();
  }

  schedule() {
    if (this.scheduleEnabled && !this._inScheduleWindow()) return;
    const active = [...this.tasks.values()].filter((t) => t.status === 'downloading').length;
    if (active >= this.maxConcurrent) return;
    const next = [...this.tasks.values()].find((t) => t.status === 'queued');
    if (!next) return;
    this.startTask(next);
  }

  pauseTask(id) {
    const task = this.tasks.get(id);
    if (!task) return;
    if (task.status === 'downloading') {
      task.segments.forEach((s) => s.pause());
      task.downloadedBytes = task.segments.reduce((a, s) => a + s.bytes, 0);
    }
    if (task.status === 'downloading' || task.status === 'queued') {
      task.status = 'paused';
    }
    task.updatedAt = Date.now();
    this._persist();
    this.emit('changed');
    this.schedule();
  }

  resumeTask(id) {
    const task = this.tasks.get(id);
    if (!task) return;
    if (['paused', 'error', 'stopped'].includes(task.status)) {
      task.status = 'queued';
      task.error = null;
      task.schedulePaused = false;
      task.updatedAt = Date.now();
      this._persist();
      this.emit('changed');
      this.schedule();
    }
  }

  stopTask(id) {
    const task = this.tasks.get(id);
    if (!task) return;
    if (task.status === 'downloading') {
      task.segments.forEach((s) => s.pause());
      task.downloadedBytes = task.segments.reduce((a, s) => a + s.bytes, 0);
    }
    task.status = 'stopped';
    task.segments = [];
    task.updatedAt = Date.now();
    this._persist();
    this.emit('changed');
    this.schedule();
  }

  async removeTask(id, deleteFile = false) {
    const task = this.tasks.get(id);
    if (!task) return;
    if (task.status === 'downloading') task.segments.forEach((s) => s.pause());

    // Delete partial files
    const partBase = path.join(this.inProgressDir, task.filename);
    const n = Math.max(task.streams, 1);
    if (n > 1) {
      for (let i = 0; i < n; i++) {
        await fsp.unlink(`${partBase}.part${i}`).catch(() => {});
      }
    }
    await fsp.unlink(`${partBase}.part`).catch(() => {});

    if (deleteFile) {
      await fsp.unlink(task.finalPath).catch(() => {});
    }

    this.tasks.delete(id);
    this._persist();
    this.emit('changed');
    this.schedule();
  }

  pauseAll() {
    for (const t of this.tasks.values()) {
      if (t.status === 'downloading' || t.status === 'queued') this.pauseTask(t.id);
    }
  }

  resumeAll() {
    for (const t of this.tasks.values()) {
      if (['paused', 'error', 'stopped'].includes(t.status)) this.resumeTask(t.id);
    }
    this.schedule();
  }

  clearFinished() {
    for (const t of [...this.tasks.values()]) {
      if (t.status === 'finished') this.tasks.delete(t.id);
    }
    this._persist();
    this.emit('changed');
  }

  _onSegmentDone(task, seg) {
    if (task.status !== 'downloading') return;
    if (task.segments.every((s) => s.status === 'done')) {
      this._finalize(task);
    }
  }

  _onSegmentError(task, seg, err) {
    if (task.status !== 'downloading') return;
    task.segments.forEach((s) => {
      if (s !== seg && s.status === 'downloading') s.pause();
    });
    task.status = 'error';
    task.error = (err && err.message) || 'Download failed';
    this._log('error', `Download failed: "${task.filename}" — ${task.error}`);
    task.downloadedBytes = task.segments.reduce((a, s) => a + s.bytes, 0);
    task.updatedAt = Date.now();
    this._persist();
    this.emit('changed');
    this.schedule();
  }

  async _finalize(task) {
    try {
      if (task.segments.length > 1) {
        await this._merge(task);
      } else {
        await fsp.rename(task.segments[0].partPath, task.finalPath).catch(async () => {
          // rename can fail across devices; fallback to copy
          await fsp.copyFile(task.segments[0].partPath, task.finalPath);
          await fsp.unlink(task.segments[0].partPath).catch(() => {});
        });
      }

      // Categorize (user override, AI, or default movies) and move to the right folder.
      const category = await this._resolveCategory(task);
      const target = targetPathFor(this.doneDir, category, task.filename);
      if (target !== task.finalPath) {
        await fsp.mkdir(path.dirname(target), { recursive: true });
        const moved = await moveFile(task.finalPath, target);
        if (moved) this._log('info', `Moved "${task.filename}" -> ${target}`);
        task.finalPath = target;
      }
      task.category = category;

      this._rescanPlex().catch(() => {});

      task.status = 'finished';
      task.finishedAt = Date.now();
      task.downloadedBytes = task.totalBytes || task.downloadedBytes;
      task.error = null;
      const secs = task.startedAt ? Math.round((task.finishedAt - task.startedAt) / 1000) : null;
      const avg = secs && secs > 0 ? fmtBytes(task.downloadedBytes / secs) + '/s' : '';
      this._log('info', `Finished: "${task.filename}" -> ${task.finalPath} (${fmtBytes(task.downloadedBytes)}${secs != null ? ' in ' + secs + 's' : ''}${avg ? ' avg ' + avg : ''})`);
    } catch (err) {
      task.status = 'error';
      task.error = 'Finalize failed: ' + err.message;
      this._log('error', `Finalize failed: "${task.filename}" — ${err.message}`);
    }
    task.segments = [];
    task.updatedAt = Date.now();
    this._persist();
    this.emit('changed');
    this.schedule();
  }

  async _merge(task) {
    const out = fs.createWriteStream(task.finalPath, { flags: 'w' });
    for (const seg of task.segments) {
      await new Promise((resolve, reject) => {
        const rs = fs.createReadStream(seg.partPath);
        rs.on('error', reject);
        rs.pipe(out, { end: false });
        rs.on('end', resolve);
      });
      await fsp.unlink(seg.partPath).catch(() => {});
    }
    out.end();
    await new Promise((resolve) => out.on('finish', resolve));
  }

  getState() {
    return {
      settings: this.getSettings(),
      downloadDir: this.downloadDir,
      tasks: [...this.tasks.values()].map((t) => this.serialize(t)),
    };
  }

  serialize(t) {
    let downloaded = t.downloadedBytes || 0;
    let speed = 0;
    let segments = [];
    if (t.segments && t.segments.length) {
      downloaded = t.segments.reduce((a, s) => a + (s.bytes || 0), 0);
      speed = t.segments.reduce((a, s) => a + (s.speed || 0), 0);
      segments = t.segments.map((s) => ({
        index: s.index,
        start: s.startOffset,
        end: s.endOffset,
        length: s.length,
        bytes: s.bytes,
        status: s.status,
        speed: s.speed,
      }));
    }
    return {
      id: t.id,
      url: t.url,
      filename: t.filename,
      status: t.status,
      totalBytes: t.totalBytes || 0,
      downloadedBytes: downloaded,
      speed,
      error: t.error,
      streams: t.streams,
      mode: t.mode || 'max',
      mimicRate: t.mimicRate || 0,
      mimicBurst: t.mimicBurst || 0,
      category: t.category || null,
      segments,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
      finishedAt: t.finishedAt,
      finalPath: t.finalPath,
    };
  }

  _persist() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(async () => {
      this._saveTimer = null;
      const data = {
        settings: this.getSettings(),
        tasks: [...this.tasks.values()].map((t) => {
          const liveBytes = t.segments && t.segments.length
            ? t.segments.reduce((a, s) => a + (s.bytes || 0), 0)
            : null;
          return {
            id: t.id,
            url: t.url,
            filename: t.filename,
            status: t.status,
            totalBytes: t.totalBytes,
            downloadedBytes: liveBytes != null ? liveBytes : t.downloadedBytes,
            error: t.error,
            streams: t.streams,
            mode: t.mode,
            mimicRate: t.mimicRate,
            mimicBurst: t.mimicBurst,
            category: t.category || null,
            schedulePaused: t.schedulePaused,
            createdAt: t.createdAt,
            updatedAt: t.updatedAt,
            finishedAt: t.finishedAt,
            finalPath: t.finalPath,
          };
        }),
      };
      await fsp.writeFile(this.stateFile, JSON.stringify(data, null, 2)).catch(() => {});
    }, 500);
  }
}

module.exports = DownloadManager;
