'use strict';

const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  createMockDownloadServer,
  createMockLLMServer,
  listen,
  startApp,
  waitFor,
} = require('./helpers/servers');

const APP_PORT = 8790;
const MOCK_PORT = 8791;
const LLM_PORT = 8792;
const BASE = `http://127.0.0.1:${APP_PORT}`;
const MOCK = `http://127.0.0.1:${MOCK_PORT}`;
const LLM_BASE = `http://127.0.0.1:${LLM_PORT}`;

let dataDir;
let appProc;
let mockServer;
let llmServer;

function pad(n) {
  return String(n).padStart(2, '0');
}

function hm(ms) {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function taskCard(page, nameSubstr) {
  return page.locator('.task', { has: page.locator('.task-name', { hasText: nameSubstr }) });
}

async function resetApp() {
  const st = await (await fetch(`${BASE}/api/state`)).json();
  for (const t of st.tasks) {
    await fetch(`${BASE}/api/tasks/${t.id}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deleteFile: true }),
    });
  }
  await fetch(`${BASE}/api/settings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      maxConcurrent: 1,
      connectionsPerFile: 1,
      mode: 'max',
      mimicRate: 0,
      mimicBurst: 0,
      scheduleEnabled: false,
      scheduleStart: '23:00',
      scheduleEnd: '07:00',
      llmBaseUrl: '',
      llmApiKey: '',
      llmModel: 'deepseek-chat',
    }),
  });
}

async function addDownload(page, url, filename) {
  await page.fill('#add-url', url);
  if (filename) await page.fill('#add-filename', filename);
  await page.click('[data-action="add-download"]');
  // Wait for the add to complete (the app clears the URL field afterwards).
  await expect(page.locator('#add-url')).toHaveValue('');
}

async function gotoSettings(page) {
  await page.click('[data-tab="settings"]');
}

test.beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'saveto-e2e-'));
  mockServer = createMockDownloadServer();
  await listen(mockServer, MOCK_PORT);
  llmServer = createMockLLMServer();
  await listen(llmServer, LLM_PORT);
  appProc = startApp({ port: APP_PORT, dataDir });
  await waitFor(`${BASE}/api/state`);
});

test.afterAll(async () => {
  if (appProc) appProc.kill();
  if (mockServer) mockServer.close();
  if (llmServer) llmServer.close();
  try {
    fs.rmSync(dataDir, { recursive: true, force: true });
  } catch {}
});

test.beforeEach(async ({ page }) => {
  await resetApp();
  await page.goto(BASE);
});

test('download completes and lands in done/ with the correct extension', async ({ page }) => {
  await addDownload(page, `${MOCK}/file.mkv`, 'My Test Movie');
  await page.click('[data-tab="finished"]');
  const card = taskCard(page, 'My Test Movie.mkv');
  await expect(card.locator('.status-badge')).toHaveText('finished');

  const doneFile = path.join(dataDir, 'downloads', 'done', 'Movies', 'My Test Movie.mkv');
  await expect.poll(() => fs.existsSync(doneFile)).toBe(true);
  expect(fs.statSync(doneFile).size).toBe(512 * 1024);
});

test('add download without filename derives name from URL', async ({ page }) => {
  await addDownload(page, `${MOCK}/file.mkv`);
  await page.click('[data-tab="finished"]');
  const card = taskCard(page, 'file.mkv');
  await expect(card.locator('.status-badge')).toHaveText('finished');
});

test('unchecking Download hours auto-applies and starts a queued download', async ({ page }) => {
  // Put the schedule window in the past so "now" is always outside it.
  const start = hm(Date.now() - 2 * 3600 * 1000);
  const end = hm(Date.now() - 1 * 3600 * 1000);
  await fetch(`${BASE}/api/settings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scheduleEnabled: true, scheduleStart: start, scheduleEnd: end }),
  });

  await addDownload(page, `${MOCK}/file.mkv`, 'Scheduled Movie');
  const card = taskCard(page, 'Scheduled Movie.mkv');
  await expect(card.locator('.status-badge')).toHaveText('queued');

  // Unchecking the checkbox must auto-apply (no Apply click needed).
  await gotoSettings(page);
  await page.uncheck('#settings-schedule-enabled');
  await expect(card.locator('.status-badge')).toHaveText('finished', { timeout: 30000 });
});

test('pause and resume a downloading task', async ({ page }) => {
  await addDownload(page, `${MOCK}/slow.mkv`);
  const card = taskCard(page, 'slow.mkv');
  await expect(card.locator('.status-badge')).toHaveText('downloading');

  await card.locator('[data-action="pause"]').click();
  await expect(card.locator('.status-badge')).toHaveText('paused');

  await card.locator('[data-action="resume"]').click();
  await expect(card.locator('.status-badge')).toHaveText(/downloading|finished/);
});

test('stop a downloading task', async ({ page }) => {
  await addDownload(page, `${MOCK}/slow.mkv`);
  const card = taskCard(page, 'slow.mkv');
  await expect(card.locator('.status-badge')).toHaveText('downloading');

  await card.locator('[data-action="stop"]').click();
  await expect(card.locator('.status-badge')).toHaveText('stopped');
});

test('pause all and resume all', async ({ page }) => {
  await addDownload(page, `${MOCK}/slow.mkv`);
  const card = taskCard(page, 'slow.mkv');
  await expect(card.locator('.status-badge')).toHaveText('downloading');

  await page.click('[data-action="pause-all"]');
  await expect(card.locator('.status-badge')).toHaveText('paused');

  await page.click('[data-action="resume-all"]');
  await expect(card.locator('.status-badge')).toHaveText(/downloading|finished/);
});

test('mimic playback throttles download speed', async ({ page }) => {
  // Enable mimic mode with a low rate via the UI (auto-applies on change).
  await gotoSettings(page);
  await page.check('#settings-mimic');
  await page.fill('#settings-mimic-rate', '100');
  await page.fill('#settings-mimic-burst', '0');
  await page.locator('#settings-mimic-burst').blur();

  await expect.poll(async () => {
    const st = await (await fetch(`${BASE}/api/state`)).json();
    return `${st.settings.mode}|${st.settings.mimicRate}|${st.settings.mimicBurst}`;
  }).toBe('mimic|102400|0');

  const t0 = Date.now();
  await addDownload(page, `${MOCK}/file.mkv`, 'Mimic Test');
  await page.click('[data-tab="finished"]');
  await expect(taskCard(page, 'Mimic Test.mkv').locator('.status-badge')).toHaveText('finished');
  const elapsed = (Date.now() - t0) / 1000;

  // 512 KB at ~100 KB/s should take several seconds (full speed is <1s).
  expect(elapsed).toBeGreaterThan(2.5);
});

test('LLM test connection shows success', async ({ page }) => {
  await gotoSettings(page);
  await page.fill('#settings-llm-url', LLM_BASE);
  await page.fill('#settings-llm-key', 'test-key');
  await page.click('[data-action="test-llm"]');
  await expect(page.locator('#llm-status')).toContainText('Connected');
});

test('LLM model dropdown is populated from the provider', async ({ page }) => {
  await gotoSettings(page);
  await page.fill('#settings-llm-url', LLM_BASE);
  await page.fill('#settings-llm-key', 'test-key');
  await page.locator('#settings-llm-key').blur();
  const sel = page.locator('#settings-llm-model');
  await expect(sel).toBeEnabled();
  await expect(sel.locator('option[value="deepseek-chat"]')).toHaveCount(1);
  await expect(sel.locator('option[value="deepseek-reasoner"]')).toHaveCount(1);
});

test('AI classifies and moves into Kids and Shows folders', async ({ page }) => {
  await fetch(`${BASE}/api/settings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ llmBaseUrl: LLM_BASE, llmApiKey: 'test-key', llmModel: 'test-model', mode: 'max' }),
  });

  await addDownload(page, `${MOCK}/file.mkv`, 'Kids Cartoon');
  await addDownload(page, `${MOCK}/file.mkv`, 'Some Show S01E02');
  await page.click('[data-tab="finished"]');
  await expect(taskCard(page, 'Kids Cartoon.mkv').locator('.status-badge')).toHaveText('finished');
  await expect(taskCard(page, 'Some Show S01E02.mkv').locator('.status-badge')).toHaveText('finished');

  const kidsFile = path.join(dataDir, 'downloads', 'done', 'Kids', 'Kids Cartoon.mkv');
  const showFile = path.join(dataDir, 'downloads', 'done', 'Shows', 'Some Show', 'Season 1', 'Some Show S01E02.mkv');
  await expect.poll(() => fs.existsSync(kidsFile)).toBe(true);
  await expect.poll(() => fs.existsSync(showFile)).toBe(true);
});

test('dropdown override moves file to chosen folder', async ({ page }) => {
  await addDownload(page, `${MOCK}/slow.mkv`, 'Override Target');
  const card = taskCard(page, 'Override Target.mkv');
  await expect(card.locator('.status-badge')).toHaveText('downloading');
  await card.locator('.cat-select').selectOption('kids');
  await page.click('[data-tab="finished"]');
  await expect(taskCard(page, 'Override Target.mkv').locator('.status-badge')).toHaveText('finished');

  const file = path.join(dataDir, 'downloads', 'done', 'Kids', 'Override Target.mkv');
  await expect.poll(() => fs.existsSync(file)).toBe(true);
});

test('remove from list keeps the file', async ({ page }) => {
  await addDownload(page, `${MOCK}/file.mkv`, 'Keep Me');
  await page.click('[data-tab="finished"]');
  const card = taskCard(page, 'Keep Me.mkv');
  await expect(card.locator('.status-badge')).toHaveText('finished');

  const doneFile = path.join(dataDir, 'downloads', 'done', 'Movies', 'Keep Me.mkv');
  await card.locator('[data-action="remove"]').click();
  await expect(card).toHaveCount(0);

  await expect.poll(() => fs.existsSync(doneFile)).toBe(true);
});

test('delete file removes the file from disk', async ({ page }) => {
  await addDownload(page, `${MOCK}/file.mkv`, 'Delete Me');
  await page.click('[data-tab="finished"]');
  const card = taskCard(page, 'Delete Me.mkv');
  await expect(card.locator('.status-badge')).toHaveText('finished');

  const doneFile = path.join(dataDir, 'downloads', 'done', 'Movies', 'Delete Me.mkv');
  await card.locator('[data-action="delete-file"]').click();
  await expect(card).toHaveCount(0);

  await expect.poll(() => fs.existsSync(doneFile)).toBe(false);
});

test('"Remove all from list (keep files)" clears finished list but keeps files', async ({ page }) => {
  await addDownload(page, `${MOCK}/file.mkv`, 'Batch A');
  await addDownload(page, `${MOCK}/file.mkv`, 'Batch B');
  await page.click('[data-tab="finished"]');
  await expect(taskCard(page, 'Batch A.mkv').locator('.status-badge')).toHaveText('finished');
  await expect(taskCard(page, 'Batch B.mkv').locator('.status-badge')).toHaveText('finished');

  const fileA = path.join(dataDir, 'downloads', 'done', 'Movies', 'Batch A.mkv');
  const fileB = path.join(dataDir, 'downloads', 'done', 'Movies', 'Batch B.mkv');

  await page.click('[data-action="clear-finished"]');
  await expect(page.locator('#finished-list .task')).toHaveCount(0);

  await expect.poll(() => fs.existsSync(fileA)).toBe(true);
  await expect.poll(() => fs.existsSync(fileB)).toBe(true);
});

test('Logs tab shows activity and tabs switch', async ({ page }) => {
  await addDownload(page, `${MOCK}/file.mkv`, 'Logged Movie');
  await expect(taskCard(page, 'Logged Movie.mkv').locator('.status-badge')).toHaveText('finished');

  await page.click('[data-tab="logs"]');
  await expect(page.locator('#logs-panel')).toBeVisible();
  await expect(page.locator('#logs-content')).toContainText('Queued "Logged Movie.mkv"');
  await expect(page.locator('#logs-content')).toContainText('Finished: "Logged Movie.mkv"');

  await page.click('[data-tab="active"]');
  await expect(page.locator('#active-panel')).toBeVisible();
  await expect(page.locator('#logs-panel')).toBeHidden();
});
