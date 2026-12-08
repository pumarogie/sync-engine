<div align="center">

<img src="assets/icon.svg" width="72" height="72" alt="sync-engine logo">

# sync-engine

**A local-first, real-time collaborative workspace in the style of Notion.**
Every edit lands in the browser's own SQLite database first, works offline, and syncs to PostgreSQL in the background.

[**Live demo**](https://sync-engine-one.vercel.app) · [Architecture](#architecture) · [Getting started](#getting-started) · [Deployment](#deployment)

![Bun](https://img.shields.io/badge/runtime-Bun%201.3-000?logo=bun)
![PostgreSQL 18](https://img.shields.io/badge/PostgreSQL-18-336791?logo=postgresql&logoColor=white)
![PowerSync](https://img.shields.io/badge/sync-PowerSync-0d9488)
![Yjs](https://img.shields.io/badge/CRDT-Yjs-f0c000)
![React 19](https://img.shields.io/badge/React-19-61dafb?logo=react&logoColor=black)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white)

</div>

---

## Overview

sync-engine combines two sync strategies on top of one PostgreSQL database:

- **Structured data** (workspaces, members, pages, databases, rows and comments) is replicated into SQLite in the browser with [PowerSync](https://www.powersync.com). Reads and writes are local and instant. Writes queue offline and are merged on the server with a hybrid logical clock.
- **Rich text** (page bodies) is a [Yjs](https://yjs.dev) CRDT edited in [TipTap](https://tiptap.dev) and synced live over WebSockets by [Hocuspocus](https://tiptap.dev/docs/hocuspocus), with live cursors and presence.

PostgreSQL stays the single source of truth. Every write is authorised and validated on the server.

## Features

| | |
| --- | --- |
| **Local-first** | The UI reads from SQLite (OPFS) in the browser. It needs no loading spinners and keeps working offline. |
| **Real-time collaboration** | Several people can edit one page at once, with live cursors and avatars. |
| **Offline editing** | You can keep editing pages, tables and comments while disconnected. Queued writes reconcile when you reconnect. |
| **Conflict resolution** | A field-level three-way merge with hybrid logical clocks. Concurrent edits to different fields are both kept. |
| **Page tree** | Nested pages with fractional ordering. Moves that would create a cycle are rejected on the server. |
| **Databases** | Table views with typed columns. Rows sync only while their database is open. |
| **Comments & @mentions** | Comments on any page or row, @mention autocomplete, resolve and reopen, and a mentions inbox. All of it works offline. |
| **Full-text search** | SQLite FTS5 over titles and page bodies, running entirely in the browser. |
| **Role-based access** | Owner, editor and viewer roles. Revoking a member closes their open editor connections immediately. |

## Architecture

```mermaid
flowchart TB
  subgraph Browser["Browser · apps/web"]
    UI["React UI"]
    SQLite[("SQLite (OPFS)")]
    YDoc[("Y.Doc + IndexedDB")]
    UI <--> SQLite
    UI <--> YDoc
  end

  API["API · apps/api<br/>Hono on Bun<br/>JWT/JWKS · RBAC · HLC merge"]
  Collab["Collab · apps/collab<br/>Hocuspocus on Bun<br/>snapshots + deltas"]
  PS["PowerSync service<br/>sync streams"]
  PG[("PostgreSQL 18<br/>wal_level=logical")]
  Redis[("Redis<br/>pub/sub")]

  SQLite -- "upload queue (POST /api/sync/upload)" --> API
  YDoc <-- "WebSocket (Yjs + awareness)" --> Collab
  API --> PG
  Collab --> PG
  API -- "revoke" --> Redis
  Redis <--> Collab
  PG -- "logical replication" --> PS
  PS -- "scoped sync streams" --> SQLite
```

### Structured lane (PowerSync)

1. The client writes to local SQLite. PowerSync queues the change and uploads it to `POST /api/sync/upload`.
2. The API applies the whole batch in one Postgres transaction:
   - **Idempotent.** Each entry carries a `mutationId` (`<clientId>:<opId>`) recorded in `processed_mutations`, so a replayed entry is skipped.
   - **Authorised.** Only owners and editors can change pages. Every member, viewers included, can comment. A rejected entry is rolled back to its savepoint and reported, and the authoritative row then syncs back to the client.
   - **Consistent.** A recursive CTE refuses parent changes that would create a cycle, `root_space_id` is recomputed for moved subtrees, and deleting a node tombstones its subtree.
   - **Merged.** Clients stamp writes with a hybrid logical clock (HLC), and PowerSync `trackPrevious` supplies the old values as a merge base. For each scalar field, and each key of the `props` JSONB, the incoming value wins if its HLC is newer **or** the server still holds the client's base value. Clocks more than five minutes in the future are rejected.
3. Postgres logical replication feeds PowerSync. Its [sync streams](infra/powersync/sync-config.yaml) send each user only the rows of workspaces they belong to.

### Rich-text lane (Yjs)

- Each page body is a `Y.Doc`, persisted locally with `y-indexeddb` and synced through `@hocuspocus/provider`.
- `apps/collab` wires Hocuspocus directly into `Bun.serve`, because the bundled server relies on a Node-only WebSocket adapter.
- On connect, the server verifies the RS256 JWT against the API's JWKS and checks membership. Viewers get read-only connections.
- Each update is appended to `doc_updates`. Every 25 deltas are compacted into `doc_snapshots`. The plain text is mirrored into `nodes.plain_text_preview`, so local search covers page bodies.
- Redis fans updates out across collab instances. Membership changes are published on `collab:revoke`, and collab then closes the affected sockets.

## Tech stack

| Layer | Technology |
| --- | --- |
| Frontend | React 19, Vite 7, TipTap 3, `@powersync/web` (wa-sqlite on OPFS), Yjs |
| API | Bun, Hono, Drizzle ORM, Zod, `jose` (RS256 JWT + JWKS) |
| Collaboration | Hocuspocus 4 on `Bun.serve`, Redis extension |
| Data | PostgreSQL 18 (`uuidv7()`, logical replication), PowerSync with Postgres bucket storage |
| Tooling | Bun workspaces, TypeScript (strict), `bun test`, Docker Compose |

## Repository layout

```text
apps/
  web/        React client: PowerSync, TipTap/Yjs editor, comments, local search
  api/        Bun + Hono: auth/JWKS, workspaces and members, sync upload
  collab/     Bun + Hocuspocus: Yjs persistence, Redis fan-out, revocation
  tests/      Unit and Postgres-backed integration tests
packages/
  shared/     HLC, fractional ranks, Zod schemas, shared constants
  db/         Drizzle schema, SQL migrations (including the publication)
infra/
  postgres/         Replication role, bucket-storage database, publication
  powersync/        Self-hosted service config and sync streams
  powersync-cloud/  PowerSync Cloud instance config
api/index.ts        Vercel function entry (re-exports the bundled API)
```

## Getting started

### Prerequisites

- [Bun](https://bun.sh) 1.3 or newer
- Docker
- A Chromium-based browser or Safari (OPFS is required)

### Run locally

```sh
bun install

# 1. Infrastructure: Postgres 18 on port 55432, Redis on 6379
docker compose up -d postgres redis

# 2. Schema and replication publication
bun run db:migrate

# 3. API on port 4000. It must be up before PowerSync, which fetches its JWKS.
#    The first run generates an RS256 dev key in apps/api/.keys/.
bun run --filter @sync/api dev

# 4. PowerSync service on port 8080
docker compose up -d powersync

# 5. Collab server (port 1234) and web app (http://localhost:5180), in separate terminals
bun run --filter @sync/collab dev
bun run --filter @sync/web dev
```

Once the infrastructure is running, `bun run dev` starts the API, collab and web together.

### Demo walkthrough

1. Open the app in two browser profiles, or one normal and one private window.
2. Sign in as **Alice** (owner) in one and **Bob** (editor) in the other. The first sign-in seeds the shared *Acme Team* workspace.
3. Type in **Welcome**. Both windows show live cursors and avatars.
4. Leave a comment that mentions `@bob`. It appears in Bob's **Mentions** inbox.
5. In **Roadmap**, edit cells. Changes land instantly in local SQLite and sync to the other window.
6. Tick **Simulate offline** in one window and keep editing in both. The top bar counts queued writes. Untick it and both windows reconcile.
7. Switch to **Charlie** (viewer). Pages are read-only and the collab socket is `readOnly`, but Charlie can still comment.
8. As Alice, remove Bob under **Members**. Bob's open editor connections close immediately.

## Configuration

| Variable | Default | Used by |
| --- | --- | --- |
| `DATABASE_URL` | `postgres://postgres:postgres@localhost:55432/sync_engine` | db, api, collab |
| `REDIS_URL` | `redis://localhost:6379` (set to empty to run without Redis) | api, collab |
| `API_PORT` / `COLLAB_PORT` / `WEB_PORT` | `4000` / `1234` / `5180` | api / collab / web |
| `JWKS_URL` | `http://localhost:4000/api/auth/jwks` | collab |
| `JWT_PRIVATE_JWK` / `JWT_KEY_PATH` | generated into `apps/api/.keys/dev-jwk.json` | api |
| `POSTGRES_PORT` | `55432` | docker compose |
| `VITE_POWERSYNC_URL` / `VITE_COLLAB_URL` | `http://<host>:8080` / `ws://<host>:1234` | web |

## Testing

```sh
bun run typecheck        # tsc in every workspace
bun test                 # unit and integration tests
bun run build            # API/collab bundles and the Vite production build
docker compose config --quiet
```

The unit tests cover the HLC, fractional ranks, validation, JWT/JWKS and the merge logic. The integration tests (cycle detection, upload transactions, comment permissions, Yjs persistence) run against the migrated Docker Postgres. If it isn't reachable, they are skipped with a warning.

## Deployment

The production deployment at [sync-engine-one.vercel.app](https://sync-engine-one.vercel.app) runs on:

| Component | Platform | Config |
| --- | --- | --- |
| Web + API | Vercel (Bun runtime) | [`vercel.json`](vercel.json), [`api/index.ts`](api/index.ts) |
| PostgreSQL 18 | Neon (Vercel Marketplace), logical replication enabled | `DATABASE_URL` |
| Redis | Redis Cloud (Vercel Marketplace) | `REDIS_URL` |
| Collab | Fly.io | [`apps/collab/fly.toml`](apps/collab/fly.toml), [`Dockerfile`](apps/collab/Dockerfile) |
| PowerSync | PowerSync Cloud | [`infra/powersync-cloud/`](infra/powersync-cloud) |

- **Vercel environment:** `JWT_PRIVATE_JWK` (RS256 private JWK), `VITE_POWERSYNC_URL`, `VITE_COLLAB_URL`.
- **Fly secrets:** `DATABASE_URL`, `REDIS_URL`, `JWKS_URL`.
- **PowerSync role:** PowerSync connects as `powersync_role`, a `REPLICATION` login role. Create it before running `db:migrate` so the migrations grant it `SELECT`.

```sh
DATABASE_URL=<neon-unpooled-url> bun run db:migrate                     # schema first
POWERSYNC_DATABASE_PASSWORD=... powersync deploy --directory infra/powersync-cloud
fly deploy . --config apps/collab/fly.toml
vercel deploy --prod                                                    # or push to master
```

Pushes to `master` deploy web and API automatically. Collab and PowerSync are deployed with the commands above.

## Design notes

- **Two lanes, one source of truth.** Row data needs authorisation and server-side merge rules. Prose needs character-level merging. Each lane uses the tool built for it, and both persist to the same Postgres database.
- **The server owns identity.** A comment's `author_id` comes from the JWT subject, never from the client, and a comment's body cannot change after it is created.
- **Rejected writes self-heal.** A rejected entry is still recorded as processed, so retries stay idempotent, and PowerSync syncs the authoritative row back to the client.
- **Demo authentication.** The demo users (Alice, Bob, Charlie) can be picked without a password. Real sign-in can replace the token endpoint without touching PowerSync or collab, because both trust the API's JWKS.
