import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

const CROSSPOINT_DB = process.env.CROSSPOINT_DB || "/crosspoint-data/crosspoint.db";
const STATE_DB = process.env.STATE_DB || "/state/synced_sessions.db";
const READWISE_TOKEN = process.env.READWISE_TOKEN;
const TIMEZONE = process.env.TIMEZONE || "Europe/Madrid";
const COALESCE_GAP_SECONDS = Number(process.env.COALESCE_GAP_SECONDS || 600);
const SETTLE_SECONDS = Number(process.env.SETTLE_SECONDS || 600);
const MIN_SESSION_SECONDS = Number(process.env.MIN_SESSION_SECONDS || 30);
const SYNC_INTERVAL_SEC = Number(process.env.SYNC_INTERVAL_SEC || 300);
const PUBLISH_TO_FEED = (process.env.PUBLISH_TO_FEED || "false").toLowerCase() === "true";
const MCP_URL = "https://mcp2.readwise.io/mcp";

const DRY_RUN = process.argv.includes("--dry-run");
const RUN_ONCE = process.argv.includes("--once") || DRY_RUN;

if (!READWISE_TOKEN) {
  console.error("[ERROR] READWISE_TOKEN env var is required");
  process.exit(1);
}

function normalize(str) {
  return (str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\([^)]*\)|\[[^\]]*\]/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function tokenOverlap(a, b) {
  const ta = new Set(normalize(a).split(" ").filter((w) => w.length > 1));
  const tb = new Set(normalize(b).split(" ").filter((w) => w.length > 1));
  if (!ta.size || !tb.size) return 0;
  let inter = 0;
  for (const w of ta) if (tb.has(w)) inter++;
  return inter / Math.max(ta.size, tb.size);
}

async function mcpCall(name, args = {}) {
  const res = await fetch(MCP_URL, {
    method: "POST",
    headers: {
      Authorization: `Token ${READWISE_TOKEN}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: Date.now(),
      method: "tools/call",
      params: { name, arguments: args },
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    throw new Error(`MCP HTTP ${res.status}: ${await res.text()}`);
  }
  const ct = res.headers.get("content-type") || "";
  const txt = await res.text();
  let rpc;
  if (ct.includes("text/event-stream")) {
    const dataLine = txt.split("\n").find((l) => l.startsWith("data:"));
    if (!dataLine) throw new Error(`Unexpected SSE response: ${txt.slice(0, 200)}`);
    rpc = JSON.parse(dataLine.slice(5).trim());
  } else {
    rpc = JSON.parse(txt);
  }
  if (rpc.error) {
    throw new Error(`MCP error: ${JSON.stringify(rpc.error)}`);
  }
  if (rpc.result?.isError) {
    throw new Error(`MCP tool error (${name}): ${JSON.stringify(rpc.result.content)}`);
  }
  if (rpc.result?.structuredContent) return rpc.result.structuredContent;
  const textPart = rpc.result?.content?.find((c) => c.type === "text")?.text;
  return textPart ? JSON.parse(textPart) : rpc.result;
}

function initStateDb() {
  fs.mkdirSync(path.dirname(STATE_DB), { recursive: true });
  const db = new DatabaseSync(STATE_DB);
  db.exec(`
    CREATE TABLE IF NOT EXISTS synced_sessions (
      session_key TEXT PRIMARY KEY,
      document TEXT NOT NULL,
      device_id TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      ended_at INTEGER NOT NULL,
      active_seconds INTEGER NOT NULL,
      paused_seconds INTEGER NOT NULL,
      book_id INTEGER NOT NULL,
      readwise_session_id INTEGER,
      percent_at_start REAL,
      percent_at_end REAL,
      raw_session_ids TEXT NOT NULL,
      synced_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS book_matches (
      document TEXT PRIMARY KEY,
      title TEXT,
      author TEXT,
      book_id INTEGER NOT NULL,
      matched_title TEXT,
      updated_at INTEGER NOT NULL
    );
  `);
  return db;
}

function openCrosspointSnapshot() {
  const snapDir = "/tmp/cp-snap";
  fs.mkdirSync(snapDir, { recursive: true });
  const base = path.basename(CROSSPOINT_DB);
  const srcDir = path.dirname(CROSSPOINT_DB);
  for (const suffix of ["", "-wal", "-shm"]) {
    const src = path.join(srcDir, base + suffix);
    const dst = path.join(snapDir, base + suffix);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, dst);
    } else if (fs.existsSync(dst)) {
      fs.unlinkSync(dst);
    }
  }
  return new DatabaseSync(path.join(snapDir, base), { readOnly: true });
}

const SHELF_PRIORITY = {
  currently_reading: 5,
  finished: 4,
  paused: 3,
  want_to_read: 2,
  interested: 1,
  unsorted: 0,
};

async function fetchAllReadwiseBooks() {
  const books = [];
  let cursor = null;
  for (let page = 0; page < 20; page++) {
    const body = await mcpCall("books_list_books", { limit: 1000, cursor });
    for (const b of body.results || []) {
      if (b.status !== "deleted") books.push(b);
    }
    cursor = body.next_cursor;
    if (!cursor) break;
  }
  return books;
}

function findBestBookMatch(books, title, author) {
  const normTitle = normalize(title);
  if (!normTitle) return null;
  let best = null;
  let bestScore = -1;

  for (const b of books) {
    const candTitles = [b.title, b.product?.title].filter(Boolean);
    const candAuthor = b.author || b.product?.author || "";
    let titleScore = 0;
    for (const ct of candTitles) {
      const nc = normalize(ct);
      if (nc === normTitle) {
        titleScore = 1.0;
        break;
      }
      if (nc.startsWith(normTitle) || normTitle.startsWith(nc)) {
        titleScore = Math.max(titleScore, 0.9);
      }
      titleScore = Math.max(titleScore, tokenOverlap(normTitle, nc));
    }
    if (titleScore < 0.75) continue;

    const authorScore = author && candAuthor ? tokenOverlap(author, candAuthor) : 0.5;
    const shelfScore = (SHELF_PRIORITY[b.status] ?? 0) / 100;
    const recencyTie = (b.id || 0) / 1e12;
    const score = titleScore * 10 + authorScore * 2 + shelfScore + recencyTie;

    if (score > bestScore) {
      bestScore = score;
      best = b;
    }
  }
  return best;
}

async function resolveReadwiseBook(stateDb, rwBooksCache, doc) {
  const cached = stateDb
    .prepare("SELECT book_id, matched_title FROM book_matches WHERE document = ?")
    .get(doc.document);
  if (cached) return { id: cached.book_id, title: cached.matched_title };

  if (!rwBooksCache.loaded) {
    rwBooksCache.books = await fetchAllReadwiseBooks();
    rwBooksCache.loaded = true;
    console.log(`[INFO] Loaded ${rwBooksCache.books.length} books from Readwise Books`);
  }

  let match = findBestBookMatch(rwBooksCache.books, doc.title, doc.author);
  if (!match) {
    if (DRY_RUN) {
      console.log(`[DRY-RUN] Would create book in Readwise Books: "${doc.title}" by "${doc.author || ""}"`);
      return { id: -1, title: doc.title };
    }
    console.log(`[INFO] Book not in Readwise Books yet, creating: "${doc.title}" by "${doc.author || ""}"`);
    const created = await mcpCall("books_create_books", {
      items: [
        {
          product: {
            title: doc.title,
            author: doc.author || null,
          },
          status: "currently_reading",
        },
      ],
    });
    const item = created?.results?.[0] || created?.items?.[0];
    const bookId = item?.book?.id || item?.id;
    if (!bookId) {
      throw new Error(`Failed to create book "${doc.title}": ${JSON.stringify(created)}`);
    }
    match = { id: bookId, title: item?.book?.title || doc.title };
    rwBooksCache.books.push(match);
  }

  if (!DRY_RUN) {
    stateDb
      .prepare(
        `INSERT INTO book_matches (document, title, author, book_id, matched_title, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(document) DO UPDATE SET book_id=excluded.book_id, matched_title=excluded.matched_title, updated_at=excluded.updated_at`
      )
      .run(doc.document, doc.title, doc.author || "", match.id, match.title || doc.title, Math.floor(Date.now() / 1000));
  }
  return { id: match.id, title: match.title || doc.title };
}

function coalesceSessions(rawRows) {
  const merged = [];
  for (const r of rawRows) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      prev.document === r.document &&
      prev.device_id === r.device_id &&
      r.started_at - prev.ended_at <= COALESCE_GAP_SECONDS
    ) {
      prev.ended_at = Math.max(prev.ended_at, r.ended_at);
      prev.seconds += r.seconds;
      prev.raw_ids.push(r.session_id);
    } else {
      merged.push({
        document: r.document,
        device_id: r.device_id,
        title: r.title || (r.filename ? r.filename.replace(/\.[^.]+$/, "") : r.document),
        author: r.author || "",
        started_at: r.started_at,
        ended_at: r.ended_at,
        seconds: r.seconds,
        raw_ids: [r.session_id],
      });
    }
  }
  return merged;
}

function buildProgressTimeline(cpDb, docId) {
  const pts = cpDb
    .prepare(
      `SELECT at, percentage FROM progress_log WHERE document = ? ORDER BY at ASC`
    )
    .all(docId)
    .map((r) => ({ at: r.at, pct: Math.max(0, Math.min(1, Number(r.percentage))) }));

  // Ensure latest progress row is included if newer than progress_log
  const latest = cpDb
    .prepare(`SELECT updated_at as at, MAX(percentage) as percentage FROM progress WHERE document = ? GROUP BY updated_at ORDER BY updated_at DESC LIMIT 1`)
    .get(docId);
  if (latest && latest.percentage != null) {
    const lastPt = pts[pts.length - 1];
    if (!lastPt || latest.at > lastPt.at) {
      pts.push({ at: latest.at, pct: Math.max(0, Math.min(1, Number(latest.percentage))) });
    }
  }
  return pts;
}

function assignPercentages(docSessions, progressPts) {
  if (!progressPts.length) {
    for (const s of docSessions) {
      s.percent_at_start = 0;
      s.percent_at_end = 0;
    }
    return;
  }

  // Group sessions into intervals between progress checkpoints
  // Checkpoint i covers sessions with ended_at <= pts[i].at (or after last checkpoint)
  let prevPct = progressPts[0].pct;
  let prevAt = -Infinity;
  const used = new Set();

  for (let i = 0; i < progressPts.length; i++) {
    const cp = progressPts[i];
    const bucket = [];
    for (let j = 0; j < docSessions.length; j++) {
      if (used.has(j)) continue;
      const s = docSessions[j];
      if (s.started_at <= cp.at + 3600) {
        bucket.push({ idx: j, s });
        used.add(j);
      }
    }
    if (!bucket.length) {
      prevPct = Math.max(prevPct, cp.pct);
      prevAt = cp.at;
      continue;
    }

    const startPct = i === 0 ? Math.max(0, Math.min(cp.pct, prevPct)) : prevPct;
    const endPct = Math.max(startPct, cp.pct);
    const totalSec = bucket.reduce((acc, b) => acc + Math.max(1, b.s.seconds), 0);
    let cursor = startPct;

    for (const { s } of bucket) {
      const share = Math.max(1, s.seconds) / totalSec;
      const next = Math.min(endPct, cursor + (endPct - startPct) * share);
      s.percent_at_start = Number(cursor.toFixed(6));
      s.percent_at_end = Number(next.toFixed(6));
      cursor = next;
    }
    // Snap final session in bucket cleanly to endPct
    bucket[bucket.length - 1].s.percent_at_end = Number(endPct.toFixed(6));
    prevPct = endPct;
    prevAt = cp.at;
  }

  // Any sessions after the last recorded progress point keep last known pct
  const finalPct = Number(prevPct.toFixed(6));
  for (let j = 0; j < docSessions.length; j++) {
    if (!used.has(j)) {
      docSessions[j].percent_at_start = finalPct;
      docSessions[j].percent_at_end = finalPct;
    }
  }
}

async function fetchExistingSessionsForBook(bookId) {
  if (bookId <= 0) return [];
  const existing = [];
  let cursor = null;
  for (let p = 0; p < 10; p++) {
    const body = await mcpCall("books_list_sessions", { book_ids: [bookId], limit: 200, cursor });
    for (const s of body.results || []) {
      if (!s.is_deleted) existing.push(s);
    }
    cursor = body.next_cursor;
    if (!cursor) break;
  }
  return existing;
}

function overlapsExisting(session, existingList) {
  for (const ex of existingList) {
    const exStart = Math.floor(Date.parse(ex.started_at) / 1000);
    const exEnd = Math.floor(Date.parse(ex.ended_at) / 1000);
    if (Math.abs(exStart - session.started_at) <= 120) return ex;
    if (session.started_at < exEnd && session.ended_at > exStart) return ex;
  }
  return null;
}

async function syncOnce(stateDb) {
  const cpDb = openCrosspointSnapshot();
  try {
    const nowSec = Math.floor(Date.now() / 1000);

    // Map device_id -> human-friendly device model from progress table
    const deviceNames = new Map();
    for (const row of cpDb.prepare("SELECT DISTINCT device_id, device FROM progress WHERE device IS NOT NULL").all()) {
      deviceNames.set(row.device_id, row.device);
    }

    const rawRows = cpDb
      .prepare(
        `SELECT rs.user_id, rs.device_id, rs.session_id, rs.document, rs.started_at, rs.ended_at, rs.seconds,
                d.title, d.author, d.filename
         FROM reading_sessions rs
         LEFT JOIN documents d ON d.user_id = rs.user_id AND d.document = rs.document
         ORDER BY rs.document, rs.device_id, rs.started_at ASC`
      )
      .all();

    const coalesced = coalesceSessions(rawRows);

    // Group by document so we can compute accurate progress percentages
    const byDoc = new Map();
    for (const s of coalesced) {
      if (!byDoc.has(s.document)) byDoc.set(s.document, []);
      byDoc.get(s.document).push(s);
    }
    for (const [docId, docSessions] of byDoc) {
      const pts = buildProgressTimeline(cpDb, docId);
      assignPercentages(docSessions, pts);
    }

    // Filter to settled, non-trivial, unsynced sessions
    const candidates = [];
    for (const s of coalesced) {
      if (s.seconds < MIN_SESSION_SECONDS) continue;
      if (nowSec - s.ended_at < SETTLE_SECONDS) continue;
      const key = `${s.document}:${s.device_id}:${s.started_at}`;
      const already = stateDb.prepare("SELECT 1 FROM synced_sessions WHERE session_key = ?").get(key);
      if (already) continue;
      candidates.push({ ...s, key });
    }

    if (!candidates.length) {
      console.log(`[INFO] ${new Date().toISOString()} No new settled e-reader sessions to sync (total coalesced=${coalesced.length}).`);
      return;
    }

    console.log(`[INFO] Found ${candidates.length} candidate session(s) to sync to Readwise Books.`);

    const rwBooksCache = { loaded: false, books: [] };
    const existingByBook = new Map();
    const toUpload = [];

    for (const s of candidates) {
      const book = await resolveReadwiseBook(stateDb, rwBooksCache, s);
      if (!existingByBook.has(book.id)) {
        existingByBook.set(book.id, await fetchExistingSessionsForBook(book.id));
      }
      const dup = overlapsExisting(s, existingByBook.get(book.id));
      const span = Math.max(s.seconds, s.ended_at - s.started_at);
      const paused = Math.max(0, span - s.seconds);
      // Cap span to < 24h per Readwise API constraint
      const endedAt = Math.min(s.ended_at, s.started_at + 86399);
      const safePaused = Math.min(paused, Math.max(0, endedAt - s.started_at - 1));

      if (dup) {
        console.log(`[SKIP-DUP] "${s.title}" (${new Date(s.started_at * 1000).toISOString()}) overlaps Readwise session #${dup.id}`);
        if (!DRY_RUN) {
          stateDb
            .prepare(
              `INSERT OR IGNORE INTO synced_sessions
               (session_key, document, device_id, started_at, ended_at, active_seconds, paused_seconds, book_id, readwise_session_id, percent_at_start, percent_at_end, raw_session_ids, synced_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(s.key, s.document, s.device_id, s.started_at, endedAt, s.seconds, safePaused, book.id, dup.id, s.percent_at_start, s.percent_at_end, JSON.stringify(s.raw_ids), nowSec);
        }
        continue;
      }

      const modelName = deviceNames.get(s.device_id) || "CrossInk X4";
      const payload = {
        book_id: book.id,
        started_at: new Date(s.started_at * 1000).toISOString(),
        ended_at: new Date(endedAt * 1000).toISOString(),
        paused_seconds: safePaused,
        format: "ebook",
        percent_at_start: s.percent_at_start,
        percent_at_end: s.percent_at_end,
        timezone: TIMEZONE,
        device: {
          type: "E-Reader",
          vendor: "CrossPoint",
          model: modelName,
        },
        publish_to_feed: PUBLISH_TO_FEED,
      };
      toUpload.push({ s, book, payload, endedAt, safePaused });
    }

    if (!toUpload.length) {
      console.log("[INFO] All candidates already existed in Readwise Books.");
      return;
    }

    if (DRY_RUN) {
      console.log(`[DRY-RUN] Would create ${toUpload.length} session(s) in Readwise Books:`);
      for (const u of toUpload) {
        console.log(`  - [${u.book.id}] "${u.book.title}": ${u.payload.started_at} -> ${u.payload.ended_at} | active=${u.s.seconds}s paused=${u.payload.paused_seconds}s | pct=${u.payload.percent_at_start} -> ${u.payload.percent_at_end} | dev=${u.payload.device.model}`);
      }
      return;
    }

    // Batch in groups of 10 (API maxItems = 10)
    for (let i = 0; i < toUpload.length; i += 10) {
      const batch = toUpload.slice(i, i + 10);
      const resp = await mcpCall("books_create_sessions", {
        items: batch.map((b) => b.payload),
      });
      const results = resp?.results || resp?.items || [];
      for (let j = 0; j < batch.length; j++) {
        const u = batch[j];
        const r = results[j] || {};
        const rwId = r.session?.id || r.id || null;
        if (r.status === "error" || r.error) {
          console.error(`[ERROR] Failed session for "${u.book.title}" (${u.payload.started_at}):`, JSON.stringify(r));
          continue;
        }
        console.log(`[SYNCED] "${u.book.title}" (${u.payload.started_at}, ${u.s.seconds}s) -> Readwise session #${rwId} (status=${r.status || "ok"})`);
        stateDb
          .prepare(
            `INSERT OR REPLACE INTO synced_sessions
             (session_key, document, device_id, started_at, ended_at, active_seconds, paused_seconds, book_id, readwise_session_id, percent_at_start, percent_at_end, raw_session_ids, synced_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(u.s.key, u.s.document, u.s.device_id, u.s.started_at, u.endedAt, u.s.seconds, u.safePaused, u.book.id, rwId, u.s.percent_at_start, u.s.percent_at_end, JSON.stringify(u.s.raw_ids), nowSec);
      }
    }
  } finally {
    cpDb.close();
  }
}

async function main() {
  const stateDb = initStateDb();
  console.log(`[START] crosspoint-readwise-sync (dry_run=${DRY_RUN}, once=${RUN_ONCE}, interval=${SYNC_INTERVAL_SEC}s, gap=${COALESCE_GAP_SECONDS}s, min=${MIN_SESSION_SECONDS}s, publish_to_feed=${PUBLISH_TO_FEED})`);
  if (RUN_ONCE) {
    await syncOnce(stateDb);
    return;
  }
  while (true) {
    try {
      await syncOnce(stateDb);
    } catch (err) {
      console.error("[ERROR] Sync cycle failed:", err);
    }
    await new Promise((r) => setTimeout(r, SYNC_INTERVAL_SEC * 1000));
  }
}

main().catch((err) => {
  console.error("[FATAL]", err);
  process.exit(1);
});
