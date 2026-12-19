# ◈ NEXUS — Mission Control

A real-time, sci-fi styled mission board. Every launch, status change and progress update is written to SQLite and pushed instantly to every open tab over Server-Sent Events.

**Zero dependencies:** the server, database and live sync all use Node built-ins. There's nothing to `npm install`.

## Features

- **Command bar launch.** Type `Train vision model !high #ai`: `!low|!med|!high|!crit` sets priority and `#sector` sets the sector. Press `/` to focus it from anywhere.
- **Orbital view (canvas).** Each mission is a glowing node. The ring shows priority (inner = critical), colour shows status (grey queued, cyan active, green done), size and the outer arc show progress, and speed rises when a mission is active. Hover a node for details.
- **Live multi-client sync.** Open two tabs, change one, and watch the other update. The header shows uplink status and reconnects automatically.
- **Mission list.** Filter by status, drag the progress slider (moving it auto-activates a queued mission, 100% completes it), cycle status, or decommission a mission.
- **Telemetry tiles.** Total, queued, active, complete, and efficiency (average progress).
- **Event stream.** A persistent, terminal-style audit log of every action.
- **Hardened API.** Inputs are validated, SQL is parameterized, output is HTML-escaped on the client, static paths are traversal-safe, and request bodies are size-capped.

## Stack

| Layer | Tech |
|---|---|
| Server | Node.js 22+ `node:http` |
| Database | `node:sqlite` (file: `nexus.db`, created and seeded on first run) |
| Realtime | Server-Sent Events (`/api/stream`) |
| Client | Vanilla JS, Canvas 2D, CSS (glassmorphism + neon HUD) |

## Run

Requires **Node.js 22.5 or newer**.

```bash
cd nexus
npm start          # or: node --no-warnings server.js
```

Open http://localhost:4173. Set `PORT=xxxx` to change the port, and use `npm run dev` for auto-restart on file changes.

## API

| Method | Path | Body / notes |
|---|---|---|
| GET | `/api/missions` | All missions, sorted by priority |
| POST | `/api/missions` | `{ title, priority?, sector? }` → 201 |
| PATCH | `/api/missions/:id` | Any of `{ title, sector, priority, status, progress }` |
| DELETE | `/api/missions/:id` | Removes the mission |
| GET | `/api/stats` | `{ total, queued, active, done, efficiency }` |
| GET | `/api/events` | Last 40 log events |
| GET | `/api/stream` | SSE: `hello`, `upsert`, `remove`, `stats`, `log`, `ping` |

Validation: `title` 1–120 chars; `priority ∈ low|med|high|crit`; `status ∈ queued|active|done`; `progress` integer 0–100; `sector` matches `[a-z0-9-]{1,20}`.

## Project structure

```
nexus/
├── server.js        # HTTP server, REST API, SSE hub, SQLite schema + seed
├── package.json
└── public/
    ├── index.html   # HUD layout
    ├── style.css    # neon / glass theme, responsive
    └── app.js       # state, command parser, live sync, orbital renderer
```

## Ideas for next steps

- Auth plus per-user boards
- Drag nodes between rings to re-prioritize
- AI "mission planner" that splits a goal into sub-missions

## License

MIT
