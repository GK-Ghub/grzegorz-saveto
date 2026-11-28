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
- **External API** — the IPTV app sends download requests via `POST /api/download`

## Quick start

```bash
cd C:\Users\kuzma\Desktop\SaveTo
npm install
npm start
```

Open http://localhost:8787

Files are saved to `C:\Users\kuzma\Desktop\SaveTo\downloads\`.

## Settings

| Setting | Default | Meaning |
|---------|---------|---------|
| Streams per file | 1 | Parallel connections used to download a single file |
| Concurrent files | 1 | How many files download at the same time |

## API

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/state` | Full state (settings + tasks) |
| POST | `/api/download` | Add a download `{ url, filename?, streams? }` |
| POST | `/api/tasks/:id/pause` | Pause a task |
| POST | `/api/tasks/:id/resume` | Resume a task |
| POST | `/api/tasks/:id/stop` | Stop a task |
| DELETE | `/api/tasks/:id` | Remove task (body `{ deleteFile: true }` to also delete finished file) |
| POST | `/api/pause-all` | Pause everything |
| POST | `/api/resume-all` | Resume everything |
| POST | `/api/clear-finished` | Clear finished history |
| POST | `/api/settings` | Update settings |

The IPTV app sends download requests to `http://localhost:8787/api/download`.
