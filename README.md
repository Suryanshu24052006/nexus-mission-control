# NEXUS

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/Suryanshu24052006/nexus-mission-control)

A live task board for small teams in crunch week, built to feel like a spaceship console.

**Live demo:** https://nexus-mission-control-kr09.onrender.com  _(free tier: the first visit after a quiet spell takes ~30s to wake up)_

![NEXUS dashboard: orbit view, mission list and live event stream](docs/dashboard.png)

<p align="center"><img src="docs/mobile.png" alt="NEXUS on a phone" width="280" /></p>


## Why I built this

Every team I've seen in the last week before a launch ends up with the same mess: a Trello board nobody refreshes, a Slack thread with the real status, and someone asking "wait, is the login bug fixed?" in standup.

I wanted one screen you could leave open on a second monitor (or the office TV) that:

1. **updates by itself** the moment anyone changes anything,
2. shows **what's on fire at a glance**, without reading a single card, and
3. can be driven **entirely from the keyboard**, because nobody wants to click through modals at 11pm.

The sci-fi look isn't just for fun. A glowing node orbiting close to the core is easier to spot from across a room than a red label on card #47.

## How it works

**The orbit view is the board.** Every task is a node:

- **Ring = priority.** The inner ring is critical and the outer ring is low. If the inner ring is busy, you have a problem.
- **Colour = status.** Grey is queued, cyan is in progress, green is done.
- **Size and outer arc = progress.**
- **Speed:** tasks someone is actively working on orbit fast, and stalled ones barely move. A crowd of slow grey dots near the centre is your standup agenda.

**The command bar does everything:**

```
Fix checkout bug !crit #payments     → new task, critical, in the "payments" sector
/start 3                             → start task #3
/p 3 60                              → set #3 to 60%
/done 3                              → finish it
/reset 3                             → back to the queue
/del 3                               → delete it
/f active                            → show only active tasks
```

Press `/` anywhere to jump to the bar.

**Open it in two tabs** (or on two machines) and change something. The other tab updates instantly, and the event log at the bottom records who did what and when.

## Running it

You need Node 22.5 or newer. That's it, there's nothing to `npm install`.

```bash
npm start
```

Then open http://localhost:4173. To get the sample data back, delete `nexus.db` and restart.

## Architecture

```mermaid
flowchart LR
    subgraph Browser["Browser tabs"]
        UI["Command bar + list<br/>(app.js)"]
        ORB["Orbit view<br/>(canvas)"]
    end
    subgraph Server["Node 22 · server.js"]
        RL["Rate limiter<br/>30 burst · 10/s per IP"]
        API["REST API<br/>validate → write"]
        CACHE["Read cache<br/>JSON + gzip per change"]
        HUB["SSE hub<br/>broadcast to all tabs"]
    end
    DB[("SQLite · WAL<br/>missions + events")]

    UI -- "POST / PATCH / DELETE" --> RL --> API
    API -- "INSERT / UPDATE" --> DB
    API -- "invalidate" --> CACHE
    UI -- "GET" --> CACHE
    CACHE -. "miss" .-> DB
    API -- "upsert · stats · log" --> HUB
    HUB == "text/event-stream" ==> UI
    UI --> ORB
```

### What happens when someone finishes a task

```mermaid
sequenceDiagram
    actor A as You (tab 1)
    participant S as server.js
    participant D as SQLite
    actor B as Teammate (tab 2)
    A->>S: /done 3  →  PATCH /api/missions/3 {status: done}
    S->>S: rate limit + validate
    S->>D: UPDATE … RETURNING *  (progress forced to 100)
    S->>S: drop read cache
    S-->>A: 200 updated mission
    S--)A: SSE upsert + stats + log
    S--)B: SSE upsert + stats + log
    Note over A,B: both orbit views move the node to green within ~30 ms
```

## The stack, and why it's this small

I deliberately kept this to zero dependencies:

- **`node:http`** instead of Express. The API is seven routes, so it doesn't need a framework.
- **`node:sqlite`**, built into Node 22. It writes a real file and supports real SQL, with no native build step.
- **Server-Sent Events** instead of WebSockets. Updates only flow server → browser (writes go through normal REST calls), and SSE reconnects by itself.
- **Plain JS and a `<canvas>`** on the frontend. The orbit animation is about 60 lines.

Fewer moving parts means it boots in milliseconds and deploys anywhere Node runs.

### API

| Method | Path | What it does |
|---|---|---|
| GET | `/api/missions` | All tasks, most urgent first |
| POST | `/api/missions` | Create: `{ title, priority?, sector? }` |
| PATCH | `/api/missions/:id` | Update any of `title, sector, priority, status, progress` |
| DELETE | `/api/missions/:id` | Delete |
| GET | `/api/stats` | Counts plus average progress |
| GET | `/api/events` | Last 40 log entries |
| GET | `/api/stream` | Live updates (SSE) |

The server validates everything (title length, allowed priorities and statuses, progress 0–100), uses parameterized SQL everywhere, and the frontend escapes all user text before rendering it.

## Tests

```bash
npm test          # 10 API integration tests
npm run load      # 50 users for 15s, fails if p95 > 100ms
npm run stress    # ramp to breaking point, spike, 500 live tabs
```

On my laptop it serves about **1,500 req/s at p95 65ms** with 50 users, stays error-free up to 320 concurrent users, and pushes a change to **500 open tabs in about 30ms**. Full numbers, the bottleneck the first load test caught, and results from the live deployment are in [TESTING.md](TESTING.md).

## Deploying

There's a `render.yaml`, so on [Render](https://render.com) you can choose **New → Blueprint**, point it at this repo, and it deploys. One catch: on the free tier the disk resets on every redeploy, so tasks don't survive. For a real team, attach a persistent disk or swap SQLite for Postgres.

## What I'd add next

- Names on actions ("Priya moved #3 to done") with simple auth
- Drag a node to another ring to change its priority
- A daily snapshot, so you can scrub back and see how the week went

## License

[MIT](LICENSE) © 2026 Suryanshu
