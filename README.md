# Krikbuzz Live

A real-time cricket match centre: live scoreboard, ball-by-ball feed, over predictions, leaderboard, fan chat and "Ask the match". A simulator bowls an always-live match with the id `demo`, one ball every 2.5 seconds, forever.

**Live link:** https://krikbuzz-live-mfn1.onrender.com

## Run it

```bash
npm install
npm run dev          # http://localhost:5173
```

Nothing else is needed: without a `DATABASE_URL` the app uses an embedded Postgres in `.krikbuzz-live` in your home folder (change it with `DATA_DIR`). To turn on AI, copy `.env.example` to `.env` and set `LLM_PROVIDER` and `LLM_API_KEY`. For an admin account, set `ADMIN_EMAIL` and `ADMIN_PASSWORD`.

Two instances with Postgres and Redis: `docker compose up --build`, then open ports 4001 and 4002.

## Stack

| Part | Choice |
|---|---|
| Web | React, Vite, TypeScript, installable PWA |
| Server | Node, Express 5, `ws` |
| Data | Postgres |
| Scaling out | Redis pub/sub |
| AI | Any OpenAI-compatible API: Groq, Gemini, OpenRouter, OpenAI |

One process serves the site, the API and the WebSocket, so there is one URL to deploy.

## Where things are

```
src/shared/cricket.ts    scoring engine, used by the server and the browser
src/shared/simulate.ts   decides what happens on each ball
src/server/store.ts      all SQL; recordBall and predict hold the match lock
src/server/hub.ts        WebSocket fan-out, replay, gap filling
src/server/simulator.ts  bowls the balls, one owner per match
src/server/ask.ts        Ask the match
src/server/commentary.ts AI commentary and its fact check
src/server/moderation.ts chat moderation
src/web/useMatch.ts      live connection and state in the browser
```



## API

Errors are `{ "error": { "code", "message" } }`. "Token" means `Authorization: Bearer <token>`.

| Endpoint | Access | Notes |
|---|---|---|
| `GET /api/health` | open | |
| `POST /api/auth/signup`, `/login` | open | always creates a `fan` |
| `GET /api/matches`, `/matches/:id` | open | the second is a full snapshot |
| `GET /api/matches/:id/balls?since=` | open | every ball after `since` |
| `POST /api/matches/:id/predictions` | token | 409 `prediction_locked` or `already_predicted` |
| `GET /api/matches/:id/leaderboard` | open | `?scope=all` for all time; default is the current run of the match |
| `GET`, `POST /api/matches/:id/chat` | open, token | 422 abusive, 429 too fast |
| `POST /api/matches/:id/ask` | open | `refused: true` when the data cannot answer |
| `POST /api/matches/:id/simulate` | admin | starts a match; the demo is always running |
| `WS /ws?matchId=&since=` | open | `ball`, `commentary`, `chat`, `over`, `summary`, `presence`, `hello` |

`over` is 1-based everywhere: the over that contains balls 0.1 to 0.6 is over 1.

## Test it

```bash
npm test                                     # unit, contract, realtime and AI guardrail tests
npm run contract -- https://your-live-link   # the brief's API contract
npm run loadtest -- https://your-live-link   # 50 clients, plus a reconnect
```

`TEST_DATABASE_URL` runs the test suite on a real Postgres. CI does both.

## Deploy

`render.yaml` sets up the app and a database on Render: push to GitHub, choose New > Blueprint, pick the repository, and fill in the admin and AI values. The `Dockerfile` works on any host that keeps a process running and allows WebSockets. Serverless hosts such as Vercel do not suit it, because the simulator and the sockets need a long-running process.

Free plans usually sleep when nobody visits, which pauses the demo; it continues from the same ball on waking. Use a plan that stays awake, or an uptime monitor on `/api/health`, while the project is being judged.

## Decisions and limits

- **Predicting.** Only the next over is open. It locks on its first delivery.
- **Early finishes.** An over cut short by the end of an innings is scored on the runs it had. An over that was never bowled is void.
- **Kept history.** Every delivery is stored for good. That is about 35,000 balls a day; `KEEP_GAMES` can cap the demo if the database gets full.
- **AI commentary.** Every ball is sent to the model. A built-in line shows at once and is replaced when the AI line passes the fact check. Failed lines are retried up to 4 times and outages are filled in afterwards. `COMMENTARY_ALWAYS=false` pauses it while nobody is watching, to save quota.
- **Invented teams.** Teams and players are fictional, so no statistic is attributed to a real person.
