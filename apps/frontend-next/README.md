# frontend-next

Analyst dashboard of Infinity MLOps: transactions, alerts, drift reports, champion history and the agent approval screen.

Next.js 16 (App Router, Cache Components), TypeScript, Tailwind CSS 4, IBM Plex served from `@fontsource` so builds need no font download.

## Layout

| Path | Content |
|---|---|
| `src/app/login` | dev sign-in: calls `POST /api/auth/dev-token` (backend profile `local`) |
| `src/app/(dashboard)/{transactions,alerts,drift,models,agent}` | one route per section; the page is a server component, the live part a client component |
| `src/components` | shell (sidebar, champion badge, session menu), live tables, drift and model views |
| `src/hooks` | `useEventStream` (SSE with exponential backoff), `useApiResource` (token-aware fetch) |
| `src/lib/auth` | session in memory and `sessionStorage` (per tab), cleared on 401 or expiry |
| `src/lib/api` | typed client: `apiFetch`, `ApiError`, endpoint helpers, REST DTOs (`types.ts`) and Kafka contract types (`events.ts`) |

The client reads `NEXT_PUBLIC_API_BASE_URL` (default `http://localhost:8080`). Next.js inlines `NEXT_PUBLIC_*` values at build time, so the Docker image takes it as a build argument. Errors from the backend arrive as problem details and are thrown as `ApiError` with `status` and the parsed `problem`.

Live data: the Transactions page loads the latest 100 rows, then merges `transaction` events from `/api/stream/transactions`; the Alerts page does the same with `/api/stream/alerts` and sends `PATCH /api/alerts/{id}` for Acknowledge and Close. The token goes in the `Authorization` header for REST and in `?access_token=` for SSE, because `EventSource` cannot set headers. On error the stream is closed and reopened with exponential backoff and equal jitter (half of 1, 2, 4 ... 30 s fixed, the other half random, so dashboards cut by the same gateway timeout do not reconnect together). When it opens again the page reloads its latest page and merges it, so rows scored while it was down still show up, and the header shows "Live again, missed updates reloaded" for a few seconds; while any stream is down the header shows the retry countdown. A failed stream is probed with a plain request because `EventSource` hides the status: a 401, or a token past its `expiresAt`, signs the user out instead of retrying. The session also ends on its own at `expiresAt`, and the login page then says the session expired. `(dashboard)/error.tsx` catches rendering errors per page and keeps the shell usable; every page has its own loading, empty and error states.

Agent: `/agent` lists runs with their status and follows `/api/stream/agent`; `/agent/{runId}` shows the step timeline, the champion against challenger table (PR-AUC and recall at 90 % precision must beat the champion, p95 latency must stay under `gate.maxP95LatencyMs`) and, while the run awaits approval, Approve and Reject. Both open a confirmation dialog, Reject needs a reason of at least 3 characters. Only the `admin` role sees the buttons; the backend enforces the same rule. A sent decision shows as pending until the agent confirms it with `approved` or `rejected`. The Models page links each promotion to its run.

## Run and test

```bash
npm ci
npm run dev        # http://localhost:3000
npm run lint
npm test           # vitest + testing-library with coverage, fails under 70 %
npm run build
docker build --build-arg NEXT_PUBLIC_API_BASE_URL=http://localhost:8080 -t frontend-next .
```

Coverage is measured on `src/lib`, `src/components` and `src/hooks`, untested files included, and `npm test` fails when lines, statements, functions or branches drop under 70 %. A single file run through `npm test -- <file>` only covers part of that set and fails the thresholds, so use `npx vitest run <file>` for a focused loop.
