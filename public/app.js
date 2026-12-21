/* SaveTo frontend — polls /api/state and renders tasks */

let currentTab = 'active';
let state = { tasks: [], settings: {} };

const $ = (sel) => document.querySelector(sel);

function fmtBytes(n) {
  if (n == null || isNaN(n)) return '—';
  if (n === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(n) / Math.log(1024));
  return (n / Math.pow(1024, i)).toFixed(i ? 1 : 0) + ' ' + units[i];
}

function fmtSpeed(n) {
  return fmtBytes(n) + '/s';
}

function fmtTime(sec) {
  if (sec == null || !isFinite(sec) || sec < 0) return '—';
  sec = Math.round(sec);
  if (sec < 60) return sec + 's';
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m < 60) return `${m}m ${s}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
  });
  if (!res.ok) throw new Error('Request failed');
  return res.json();
}

function showToast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.add('hidden'), 2500);
}

function taskProgress(task) {
  const total = task.totalBytes;
  const done = task.downloadedBytes;
  if (!total) return task.status === 'finished' ? 100 : 0;
  return Math.min(100, (done / total) * 100);
}

function taskEta(task) {
  if (task.status === 'finished') return 'Done';
  if (task.status === 'queued') return 'Queued';
  if (task.status === 'paused') return 'Paused';
  if (task.status === 'error' || task.status === 'stopped') return '—';
  if (!task.speed || task.speed <= 0) return '—';
  const remaining = (task.totalBytes || 0) - task.downloadedBytes;
  if (remaining <= 0) return 'Finishing…';
  return fmtTime(remaining / task.speed);
}

function renderStreams(task) {
  if (!task.segments || task.segments.length <= 1) return '';
  return `
    <div class="streams">
      ${task.segments
        .map((s) => {
          const len = s.length || task.totalBytes;
          const pct = len ? Math.min(100, (s.bytes / len) * 100) : 0;
          return `
          <div class="stream-row">
            <span class="stream-label">Stream ${s.index + 1}</span>
            <div class="mini-progress"><div class="mini-fill" style="width:${pct.toFixed(1)}%"></div></div>
            <span class="stream-bytes">${fmtBytes(s.bytes)}${len ? ' / ' + fmtBytes(len) : ''}</span>
          </div>`;
        })
        .join('')}
    </div>`;
}

function categorySelect(t) {
  const opts = [
    ['', 'AI decide'],
    ['movies', 'Movies'],
    ['kids', 'Kids'],
    ['shows', 'Shows'],
  ];
  return `
    <div class="task-category">
      <label>Save to
        <select class="cat-select" data-category="${t.id}">
          ${opts.map(([v, l]) => `<option value="${v}" ${(t.category || '') === v ? 'selected' : ''}>${l}</option>`).join('')}
        </select>
      </label>
    </div>`;
}

function renderTask(t) {
  const pct = taskProgress(t);
  const active = ['queued', 'downloading', 'paused', 'error', 'stopped'].includes(t.status);
  const isFinished = t.status === 'finished';

  let actions = '';
  if (active) {
    if (t.status === 'downloading' || t.status === 'queued') {
      actions += `<button class="btn small" data-action="pause" data-id="${t.id}">Pause</button>`;
    } else if (['paused', 'error', 'stopped'].includes(t.status)) {
      actions += `<button class="btn small primary" data-action="resume" data-id="${t.id}">Resume</button>`;
    }
    if (t.status === 'downloading') {
      actions += `<button class="btn small danger" data-action="stop" data-id="${t.id}">Stop</button>`;
    }
    actions += `<button class="btn small danger" data-action="remove" data-id="${t.id}">Remove</button>`;
  } else if (isFinished) {
    actions += `<button class="btn small" data-action="remove" data-id="${t.id}">Remove from list</button>`;
    actions += `<button class="btn small danger" data-action="delete-file" data-id="${t.id}">Delete file</button>`;
  }

  return `
    <div class="task ${t.status}">
      <div class="task-head">
        <div class="task-name">${escapeHtml(t.filename)}</div>
        <span class="status-badge ${t.status}">${t.status}</span>
      </div>
      <div class="task-stats">
        <span><b>${fmtBytes(t.downloadedBytes)}</b>${t.totalBytes ? ' / ' + fmtBytes(t.totalBytes) : ''}</span>
        ${!isFinished ? `<span>Left: <b>${t.totalBytes ? fmtBytes(Math.max(0, t.totalBytes - t.downloadedBytes)) : '—'}</b></span>` : ''}
        ${active && t.status === 'downloading' ? `<span>Speed: <b>${fmtSpeed(t.speed)}</b></span>` : ''}
        ${active ? `<span>ETA: <b>${taskEta(t)}</b></span>` : ''}
        ${isFinished ? `<span>Size: <b>${fmtBytes(t.totalBytes || t.downloadedBytes)}</b></span>` : ''}
        <span>Streams: <b>${t.streams}</b></span>
      </div>
      <div class="progress"><div class="progress-fill" style="width:${pct.toFixed(1)}%"></div></div>
      ${t.error ? `<div class="task-error">⚠ ${escapeHtml(t.error)}</div>` : ''}
      ${renderStreams(t)}
      ${isFinished ? `<div class="task-path">${escapeHtml(t.finalPath)}</div>` : ''}
      ${active ? categorySelect(t) : ''}
      <div class="task-actions">${actions}</div>
    </div>`;
}

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function syncInput(el, value) {
  if (document.activeElement !== el) el.value = value;
}

function syncCheck(el, checked) {
  if (document.activeElement !== el) el.checked = checked;
}

function syncSelect(el, value) {
  if (document.activeElement === el) return;
  const v = String(value);
  if (Array.from(el.options).some((o) => o.value === v)) el.value = v;
}

function render() {
  const active = state.tasks.filter((t) => t.status !== 'finished');
  const finished = state.tasks.filter((t) => t.status === 'finished');

  $('#active-count').textContent = active.length;
  $('#finished-count').textContent = finished.length;

  // Don't rebuild the lists while a category dropdown is open/focused.
  if (!(document.activeElement && document.activeElement.closest('.cat-select'))) {
    $('#active-list').innerHTML = active.map(renderTask).join('');
    $('#finished-list').innerHTML = finished.map(renderTask).join('');
  }

  $('#active-empty').style.display = active.length ? 'none' : 'block';
  $('#finished-empty').style.display = finished.length ? 'none' : 'block';
  $('#clear-finished').style.display = finished.length ? 'inline-block' : 'none';

  syncInput($('#settings-streams'), state.settings.connectionsPerFile ?? 1);
  syncInput($('#settings-concurrent'), state.settings.maxConcurrent ?? 1);
  syncCheck($('#settings-mimic'), state.settings.mode === 'mimic');
  syncInput($('#settings-mimic-rate'), Math.round((state.settings.mimicRate || 0) / 1024));
  syncInput($('#settings-mimic-burst'), Math.round((state.settings.mimicBurst || 0) / 1048576));
  syncCheck($('#settings-schedule-enabled'), !!state.settings.scheduleEnabled);
  syncInput($('#settings-schedule-start'), state.settings.scheduleStart || '23:00');
  syncInput($('#settings-schedule-end'), state.settings.scheduleEnd || '07:00');
  syncInput($('#settings-llm-url'), state.settings.llmBaseUrl || '');
  syncSelect($('#settings-llm-model'), state.settings.llmModel || 'deepseek-chat');
  syncInput($('#settings-llm-key'), state.settings.llmApiKey || '');
  syncInput($('#settings-plex-url'), state.settings.plexUrl || '');
  syncInput($('#settings-plex-token'), state.settings.plexToken || '');
}

async function refresh() {
  try {
    state = await api('/api/state');
    render();
  } catch (err) {
    // server briefly unavailable — keep last state
  }
}

async function refreshLogs() {
  if (currentTab !== 'logs') return;
  try {
    const res = await api('/api/logs?lines=200');
    const el = $('#logs-content');
    el.textContent = res.lines.join('\n');
    el.scrollTop = el.scrollHeight;
  } catch (err) {
    // ignore — retry on next tick
  }
}

function readSettings() {
  return {
    connectionsPerFile: parseInt($('#settings-streams').value) || 1,
    maxConcurrent: parseInt($('#settings-concurrent').value) || 1,
    mode: $('#settings-mimic').checked ? 'mimic' : 'max',
    mimicRate: (parseInt($('#settings-mimic-rate').value) || 0) * 1024,
    mimicBurst: (parseInt($('#settings-mimic-burst').value) || 0) * 1048576,
    scheduleEnabled: $('#settings-schedule-enabled').checked,
    scheduleStart: $('#settings-schedule-start').value,
    scheduleEnd: $('#settings-schedule-end').value,
    llmBaseUrl: $('#settings-llm-url').value.trim(),
    llmApiKey: $('#settings-llm-key').value.trim(),
    llmModel: $('#settings-llm-model').value.trim() || 'deepseek-chat',
    plexUrl: $('#settings-plex-url').value.trim(),
    plexToken: $('#settings-plex-token').value.trim(),
  };
}

async function applySettings() {
  try {
    await api('/api/settings', { method: 'POST', body: JSON.stringify(readSettings()) });
    showToast('Settings saved');
  } catch (err) {
    showToast('Settings failed: ' + err.message);
  }
  refresh();
}

async function refreshModels() {
  const sel = $('#settings-llm-model');
  const s = readSettings();
  if (!s.llmApiKey) {
    sel.innerHTML = '<option value="">(enter LLM key)</option>';
    sel.disabled = true;
    return;
  }
  sel.disabled = false;
  sel.innerHTML = '<option value="">Loading…</option>';
  const current = s.llmModel || (state.settings && state.settings.llmModel) || '';
  try {
    const res = await api('/api/llm/models', { method: 'POST', body: JSON.stringify(s) });
    const models = res.models || [];
    let html = models.map((m) => `<option value="${escapeHtml(m)}" ${m === current ? 'selected' : ''}>${escapeHtml(m)}</option>`).join('');
    if (current && !models.includes(current)) {
      html += `<option value="${escapeHtml(current)}" selected>${escapeHtml(current)}</option>`;
    }
    sel.innerHTML = html || '<option value="">(no models)</option>';
  } catch (err) {
    sel.innerHTML = `<option value="">${escapeHtml(err.message)}</option>`;
  }
}

async function doAction(action, id) {
  try {
    if (action === 'pause') await api(`/api/tasks/${id}/pause`, { method: 'POST' });
    else if (action === 'resume') await api(`/api/tasks/${id}/resume`, { method: 'POST' });
    else if (action === 'stop') await api(`/api/tasks/${id}/stop`, { method: 'POST' });
    else if (action === 'remove') await api(`/api/tasks/${id}`, { method: 'DELETE', body: JSON.stringify({ deleteFile: false }) });
    else if (action === 'delete-file') await api(`/api/tasks/${id}`, { method: 'DELETE', body: JSON.stringify({ deleteFile: true }) });
    else if (action === 'pause-all') await api('/api/pause-all', { method: 'POST' });
    else if (action === 'resume-all') await api('/api/resume-all', { method: 'POST' });
    else if (action === 'clear-finished') await api('/api/clear-finished', { method: 'POST' });
    else if (action === 'open-folder') await api('/api/open-folder', { method: 'POST' });
    else if (action === 'apply-settings') {
      await applySettings();
    } else if (action === 'test-llm') {
      const status = $('#llm-status');
      status.textContent = 'Testing…';
      try {
        const res = await api('/api/llm/test', { method: 'POST', body: JSON.stringify(readSettings()) });
        status.textContent = res.ok ? `Connected ✓ (${res.reply})` : `Failed: ${res.error}`;
      } catch (err) {
        status.textContent = 'Failed: ' + err.message;
      }
    } else if (action === 'add-download') {
      const url = $('#add-url').value.trim();
      if (!url) return showToast('Enter a URL');
      await api('/api/download', {
        method: 'POST',
        body: JSON.stringify({
          url,
          filename: $('#add-filename').value.trim() || undefined,
          streams: parseInt($('#add-streams').value) || 1,
        }),
      });
      $('#add-url').value = '';
      $('#add-filename').value = '';
      showToast('Download added');
    }
    refresh();
  } catch (err) {
    showToast('Action failed: ' + err.message);
  }
}

document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  const { action, id } = btn.dataset;
  doAction(action, id);
});

document.querySelectorAll('#settings-panel input, #settings-panel select').forEach((el) => {
  el.addEventListener('change', () => {
    applySettings();
    if (el.id === 'settings-llm-key' || el.id === 'settings-llm-url') refreshModels();
  });
});

document.addEventListener('change', (e) => {
  const sel = e.target.closest('[data-category]');
  if (!sel) return;
  const id = sel.dataset.category;
  const category = sel.value || null;
  api(`/api/tasks/${id}/category`, { method: 'POST', body: JSON.stringify({ category }) })
    .then(() => refresh())
    .catch((err) => showToast('Category update failed: ' + err.message));
});

document.addEventListener('click', (e) => {
  const tab = e.target.closest('[data-tab]');
  if (!tab) return;
  currentTab = tab.dataset.tab;
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === tab));
  $('#active-panel').classList.toggle('hidden', currentTab !== 'active');
  $('#finished-panel').classList.toggle('hidden', currentTab !== 'finished');
  $('#logs-panel').classList.toggle('hidden', currentTab !== 'logs');
  $('#settings-panel').classList.toggle('hidden', currentTab !== 'settings');
  refreshLogs();
});

(async () => {
  await refresh();
  refreshModels();
  setInterval(refresh, 1000);
  setInterval(refreshLogs, 3000);
})();
