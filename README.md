# CrossPoint $\leftrightarrow$ Readwise Sync

Seamless reading progress & **Readwise Books reading session** synchronization between **CrossPoint / CrossInk (KOReader)** e-readers, **Readwise Reader**, and **Readwise Books**, with automated library indexing and on-the-fly book provisioning.

---

## Overview

When using a CrossPoint or CrossInk device (e.g. CrossInk X4 running CrossInk RC 2.0 or KOReader) backed by a self-hosted [`crosspoint-sync`](https://github.com/crosspoint-reader/crosspoint-sync) server:
- Reading on the e-reader automatically updates your reading progress in Readwise Reader, instantly moving books into **"Currently Reading"**.
- Reading in Readwise Reader automatically pulls forward your position when you pick up the e-reader.
- **Readwise Books Reading Sessions (`sessions-sync/sync.mjs`)**: Automatically coalesces e-reader `reading_sessions` from `crosspoint.db` and logs finished reading sessions (with duration, `paused_seconds`, interpolated start/end progress, XP, and device metadata) to **Readwise Books** via Readwise's official MCP endpoint (`https://mcp2.readwise.io/mcp` → `books_create_sessions`).
- Books opened first on the e-reader—even if not yet in Readwise—are automatically indexed, provisioned, and matched.

---

## Architecture

```mermaid
flowchart TD
    subgraph EReader["CrossPoint / CrossInk E-Reader"]
        CI["CrossInk RC 2.0 / KOReader"]
    end

    subgraph Host["Self-Hosted Server (Unraid / Docker)"]
        CS["crosspoint-sync (Port 8088)"]
        DB[("crosspoint.db (SQLite)")]
        BO["BookOrbit / Calibre"]
        BODB[("BookOrbit DB (PostgreSQL)")]
        CRON["Auto-Indexer Daemon (Cron / User Script)"]
    end

    subgraph Cloud["Readwise Cloud"]
        RW["Readwise Reader API v3"]
    end

    CI -- "PUT /syncs/progress (hash + %)" --> CS
    CI <-- "GET /syncs/progress/:doc" --> CS

    CS <--> DB
    CRON -- "1. Extract metadata" --> BODB
    CRON -- "2. Hash: md5(basename)" --> DB

    CS -- "Push Progress / Auto-Provision (createBook)" --> RW
    CS <-- "Pull Progress (2-Way Fan-in)" --> RW
```

---

## The Challenges Solved

### 1. Hash-Only Device Payloads
CrossInk and KOReader in standard sync mode send only a 32-character MD5 hash of the book's filename (`md5(path.basename(file))`), a progress string, and percentage. They **do not send book metadata** (`title` and `author` are omitted).
- **Impact**: Without metadata in `documents`, `crosspoint-sync` marked incoming books as `title: null`, failing candidate matching and dropping fan-out synchronization to Readwise.
- **Fix**: The **Library Auto-Indexer** pre-computes and syncs the exact filename hashes from BookOrbit / disk into `crosspoint.db`. When an e-reader syncs, the title and author are already known.

### 2. Readwise 20 req/min Rate Limiting
Readwise Reader enforces a strict quota of 20 requests/minute per API token. Rapid queries across library candidate pools quickly trigger `429 Too Many Requests`.
- **Fix**: Implemented a 10-minute in-memory candidate pool cache with automatic backoff and cooldown tracking (`READWISE_RATE_COOLDOWN_MS`).

### 3. Timestamp Inversion on Cold Starts
When a user has read 30% of a book in Readwise Reader and then opens the book on their e-reader for the first time (at 0%), the device's open timestamp (now) is newer than Readwise's previous update timestamp (yesterday).
- **Fix**: In `pullProgress`, if Readwise's percentage is ahead of the device's recorded progress (`pct > currentPct + 0.005`), `updatedAtMs` dynamically takes precedence (`Date.now()`), allowing Readwise's position to pull forward onto the device.

### 4. Books Opened First on Device
If a book read on the e-reader was not yet imported into Readwise Reader, matching previously failed.
- **Fix**: Implemented `createBook` in `readwise-reader.js`. If candidate matching yields no match, the connector automatically saves the book to Readwise Reader via `POST https://readwise.io/api/v3/save/` with `category: 'epub'`, acquiring a fresh document ID and immediately applying progress.

### 5. Readwise Books Reading Sessions Sidecar (`sessions-sync/sync.mjs`)
`crosspoint-sync` stores granular e-reader reading segments in `reading_sessions`, but Readwise Reader API v3 does not create Readwise Books reading sessions (with time tracking & XP).
- **Fix**: A zero-dependency Node.js 24 sidecar container (`crosspoint-readwise-sync`) reads a read-only snapshot of `crosspoint.db` every 5 minutes (no SQLite lock contention, isolated from `crosspoint-sync` Watchtower updates):
  - **Coalescing**: Merges micro-sessions for the same `(document, device_id)` within `COALESCE_GAP_SECONDS` (default 10 min), recording gaps as `paused_seconds`, and ignores accidental opens under `MIN_SESSION_SECONDS` (default 30 s).
  - **Settle window**: Waits `SETTLE_SECONDS` (default 10 min) after `ended_at` before uploading so active sessions finish cleanly.
  - **Progress interpolation**: Uses `progress_log` / `progress` checkpoints to compute monotonic `percent_at_start` → `percent_at_end` across sessions.
  - **Book matching & auto-creation**: Matches against your Readwise Books library (`books_list_books`, preferring `currently_reading` > `finished` > `paused` > `want_to_read`) and creates missing books automatically via `books_create_books`.
  - **Idempotent deduplication**: Tracks synced sessions in local `synced_sessions.db` and cross-checks existing Readwise sessions (`books_list_sessions`) before posting so sessions are never duplicated.
  - **CLI flags**: Supports `--dry-run` (preview payloads without writing) and `--once` (run a single sync pass).

---

## Repository Structure

```
├── sessions-sync/
│   └── sync.mjs             # Zero-dependency Node 24 daemon syncing reading sessions to Readwise Books
├── connectors/              # Legacy crosspoint-sync patches (upstream now includes native Reader sync)
│   ├── readwise-reader.js
│   ├── fanin.js
│   └── refresh.js
├── routes/                  # Legacy crosspoint-sync patches
├── scripts/
│   ├── sync_library.sh      # Extracts BookOrbit books & populates crosspoint.db hashes
│   └── install_user_script.sh # Automates 15-minute cron/User Scripts installation
├── docker-compose.yml       # Production-ready crosspoint-sync + crosspoint-readwise-sync deployment
├── .env.example             # Configuration template
├── LICENSE
└── README.md
```

---

## Installation & Setup

### 1. Configure Environment
Copy `.env.example` to `.env` and fill in your values:
```bash
cp .env.example .env
```
Generate an encryption key:
```bash
openssl rand -hex 32
```
Set `TOKEN_ENC_KEY` in `.env`.

### 2. Deploy `crosspoint-sync` & `crosspoint-readwise-sync`
Using Docker Compose:
```bash
docker compose up -d
```
This starts both upstream `crosspoint-sync` and the `crosspoint-readwise-sync` reading-sessions sidecar.

To test the reading-sessions sync without writing to Readwise Books:
```bash
docker exec crosspoint-readwise-sync node /app/sync.mjs --dry-run
```

### 3. Connect Readwise Reader
1. Open the CrossPoint Sync web dashboard: `http://<your-server-ip>:8088`
2. Log in with your sync account.
3. Under **Integrations**, connect **Readwise Reader** using your API Token (obtained from [readwise.io/access_token](https://readwise.io/access_token)).

### 4. Run Library Auto-Indexer
Run the library indexer to populate `documents` with your existing library:
```bash
bash scripts/sync_library.sh
```

### 5. Automate Recurring Indexing
#### On Unraid (Recommended):
Run the installer script:
```bash
bash scripts/install_user_script.sh
```
This adds **`Sync BookOrbit to CrossPoint`** under **Settings $\rightarrow$ User Scripts** running every 15 minutes.

#### On Standard Linux / Cron:
Add to your crontab:
```bash
*/15 * * * * /path/to/crosspoint-readwise-sync/scripts/sync_library.sh > /dev/null 2>&1
```

---

## Device Setup (CrossInk / KOReader)

1. On your CrossPoint or CrossInk device, go to **Settings $\rightarrow$ Sync / KOReader Sync**.
2. Set Server URL: `http://<your-server-ip>:8088` (or your reverse-proxy URL, e.g. `https://sync.yourdomain.com`).
3. Enter your username and auth key.
4. In **Settings $\rightarrow$ Connectivity / Sync**, enable:
   - **Sync on Document Close / Exit**
   - **Sync on Sleep / Suspend**

---

## Verification

To verify that reading progress is flowing correctly:
1. Open any book on your CrossInk device and turn a few pages.
2. Close the document or put the device to sleep.
3. Refresh your [Readwise Reader](https://read.readwise.io) shelf:
   - The book will appear immediately under **"Currently Reading"** with the exact percentage synced.

---

## License

MIT License. See [LICENSE](LICENSE) for details.
