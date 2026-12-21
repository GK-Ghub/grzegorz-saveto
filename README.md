# SaveTo — Download Manager

A standalone, generic, resumable download manager with parallel-stream support.

## Features

- **Resumable downloads** — partial files are kept and resumed via HTTP Range requests
- **Parallel streams** — split one file into N concurrent connections (default 1)
- **Queue** — files wait in a queue and download one at a time (configurable)
- **Live progress** — per-task and per-stream progress bars, speed, ETA, remaining
- **Controls** — pause, resume, stop, remove, plus global pause-all / resume-all
- **Finished tab** — history of completed downloads with file paths
- **Persistent state** — tasks survive a restart (`tasks.json`), and partial files are kept for resume
- **Auto-resume** — downloads that were running when the app restarted resume automatically
- **Proper extensions** — the file extension is taken from the download URL when the given filename has none
- **Organized folders** — in-progress parts live in `downloads/in_progress/`, finished files in `downloads/done/`
- **Media classification** — finished files are sorted into `done/Movies`, `done/Kids` and `done/Shows` (AI decides, or pick per download); series are grouped by show and season
- **LLM integration** — connect any OpenAI-compatible API (e.g. DeepSeek) to classify titles automatically
- **Auto-apply settings** — changes to streams, download hours, mimic mode, etc. apply immediately on change (no separate Apply step)
- **Activity log** — every request, response, schedule change, transfer rate and error is written to `saveto.log` and shown in the **Logs** tab
- **External API** — the IPTV app sends download requests via `POST /api/download`

## Quick start

```bash
cd C:\Users\kuzma\Desktop\SaveTo
npm install
npm start
```

Open http://localhost:8787

Files are saved to `C:\Users\kuzma\Desktop\SaveTo\downloads\done\` (partial downloads are kept in `downloads\in_progress\`).

On startup, existing files are migrated automatically: finished files get the
correct extension (derived from the URL) and are moved to `done/`, while
in-progress `.part` files are moved to `in_progress/`.

## Media classification

Finished files are moved into one of three folders under `downloads/done/`:

- `Movies/` — regular films
- `Kids/` — children's movies/cartoons
- `Shows/` — episodic TV, grouped as `Shows/<Show>/Season N/<file>` when a season/episode pattern (e.g. `S01E02`, `1x02`) is detected

How the category is decided:

1. If you picked a category in the download's **Save to** dropdown, that wins.
2. Otherwise, if an LLM is configured, it classifies the title (`movie`, `kids`, `series`).
3. Otherwise it defaults to `Movies`.

### LLM settings

All settings live in the **Settings** tab. Set **LLM URL** (e.g. `https://api.deepseek.com`) and **LLM Key**, then the **LLM Model** dropdown is populated automatically from your provider (`GET /models`). Press **Test LLM** to confirm the connection. Any OpenAI-compatible chat-completions endpoint works.

On startup, already-finished files are sorted into these folders (using the LLM when configured, otherwise a season/episode filename heuristic).

## Logs

A detailed activity log is written to `saveto.log` in the data directory and is
viewable in the **Logs** tab of the UI (or `GET /api/logs?lines=200`). It records
download requests, server responses (HTTP codes, content-length, redirects),
start/stop reasons (e.g. download-hours window), transfer rates, and errors.

## Settings

| Setting | Default | Meaning |
|---------|---------|---------|
| Streams per file | 1 | Parallel connections used to download a single file |
| Concurrent files | 1 | How many files download at the same time |

## API

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/state` | Full state (settings + tasks) |
| GET | `/api/logs?lines=200` | Recent activity log lines |
| POST | `/api/download` | Add a download `{ url, filename?, streams? }` |
| POST | `/api/tasks/:id/category` | Set a task category `{ category: movies|kids|shows|null }` |
| POST | `/api/llm/test` | Test the LLM connection |
| POST | `/api/tasks/:id/pause` | Pause a task |
| POST | `/api/tasks/:id/resume` | Resume a task |
| POST | `/api/tasks/:id/stop` | Stop a task |
| DELETE | `/api/tasks/:id` | Remove task (body `{ deleteFile: true }` to also delete finished file) |
| POST | `/api/pause-all` | Pause everything |
| POST | `/api/resume-all` | Resume everything |
| POST | `/api/clear-finished` | Clear finished history |
| POST | `/api/settings` | Update settings |

The IPTV app sends download requests to `http://localhost:8787/api/download`.

## Tests

End-to-end tests use Playwright (Chromium) and cover the download flow and every
UI action (add, pause/resume, stop, pause-all/resume-all, remove-keeps-file,
delete-file, clear-finished-keeps-files, download-hours toggle, logs).

```bash
npm install
npx playwright install chromium
npm test
```
