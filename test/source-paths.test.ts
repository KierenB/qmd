/**
 * source-paths.test.ts - Tests for source_path / sourcePath feature
 *
 * Verifies that actual filesystem paths (with spaces, special chars) are
 * preserved separately from the handelize'd token-friendly path, preventing:
 * 1. Lossy path normalization (spaces/chars mangled in results)
 * 2. Index collisions between files that handelize identically
 */

import { describe, test, expect, beforeAll, afterAll } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unlink, mkdtemp, writeFile, rmdir } from "node:fs/promises";
import YAML from "yaml";
import { openDatabase } from "../src/db.js";
import type { Database } from "../src/db.js";
import {
  createStore,
  hashContent,
  insertContent,
  insertDocument,
  findActiveDocument,
  deactivateDocument,
  getActiveDocumentPaths,
  searchFTS,
  findDocument,
  findDocumentByDocid,
} from "../src/store.js";
import type { Store } from "../src/store.js";
import type { CollectionConfig } from "../src/collections.js";

// =============================================================================
// Test setup
// =============================================================================

let testDir: string;
let testConfigDir: string;

async function makeStore(): Promise<{ store: Store; dbPath: string; configDir: string }> {
  const dbPath = join(testDir, `sp-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`);
  const configDir = await mkdtemp(join(testDir, "cfg-"));
  const cfg: CollectionConfig = { collections: {} };
  await writeFile(join(configDir, "index.yml"), YAML.stringify(cfg));
  process.env.QMD_CONFIG_DIR = configDir;
  const store = createStore(dbPath);
  return { store, dbPath, configDir };
}

async function teardown(store: Store, dbPath: string, configDir: string): Promise<void> {
  store.close();
  try { await unlink(dbPath); } catch { /* ignore */ }
  try {
    const { readdir, unlink: u, rmdir: r } = await import("node:fs/promises");
    for (const f of await readdir(configDir)) await u(join(configDir, f));
    await r(configDir);
  } catch { /* ignore */ }
  delete process.env.QMD_CONFIG_DIR;
}

beforeAll(async () => {
  testDir = await mkdtemp(join(tmpdir(), "qmd-sp-test-"));
});

afterAll(async () => {
  try { await rmdir(testDir); } catch { /* ignore */ }
});

// =============================================================================
// Tests
// =============================================================================

describe("source_path — collision prevention", () => {
  test("two files that handelize identically are stored as separate documents", async () => {
    const { store, dbPath, configDir } = await makeStore();
    const now = new Date().toISOString();
    const col = "docs";

    // "my file.md" and "my_file.md" both handelize to "my-file.md"
    const fileA = "my file.md";
    const fileB = "my_file.md";
    const bodyA = "# File A\n\nContent for file with spaces.";
    const bodyB = "# File B\n\nContent for file with underscore.";
    const hashA = await hashContent(bodyA);
    const hashB = await hashContent(bodyB);

    insertContent(store.db, hashA, bodyA, now);
    insertContent(store.db, hashB, bodyB, now);

    // Both inserts should succeed without collision
    expect(() => {
      insertDocument(store.db, col, "my-file.md", fileA, "File A", hashA, now, now);
    }).not.toThrow();
    expect(() => {
      insertDocument(store.db, col, "my-file.md", fileB, "File B", hashB, now, now);
    }).not.toThrow();

    // Both documents exist with distinct source_path values
    const rows = store.db.prepare(`
      SELECT source_path, hash FROM documents
      WHERE collection = ? AND active = 1
      ORDER BY source_path
    `).all(col) as { source_path: string; hash: string }[];

    expect(rows).toHaveLength(2);
    expect(rows.map(r => r.source_path)).toContain(fileA);
    expect(rows.map(r => r.source_path)).toContain(fileB);
    expect(rows[0]!.hash).not.toBe(rows[1]!.hash);

    await teardown(store, dbPath, configDir);
  });
});

describe("source_path — preserved in search results", () => {
  test("searchFTS returns sourcePath matching the original filename with spaces", async () => {
    const { store, dbPath, configDir } = await makeStore();
    const now = new Date().toISOString();
    const col = "vault";

    const originalPath = "Meeting Notes/2024 Q1 Review.md";
    const body = "# Q1 Review\n\nQuarterly review notes with important context.";
    const hash = await hashContent(body);

    insertContent(store.db, hash, body, now);
    insertDocument(store.db, col, "meeting-notes/2024-q1-review.md", originalPath, "Q1 Review", hash, now, now);

    const results = searchFTS(store.db, "quarterly review", 10);

    expect(results.length).toBeGreaterThan(0);
    expect(results[0]!.sourcePath).toBe(originalPath);
    // displayPath is the handelize'd version
    expect(results[0]!.displayPath).toBe(`${col}/meeting-notes/2024-q1-review.md`);

    await teardown(store, dbPath, configDir);
  });
});

describe("source_path — in get response", () => {
  test("findDocumentByDocid returns sourcePath matching the original filename", async () => {
    const { store, dbPath, configDir } = await makeStore();
    const now = new Date().toISOString();
    const col = "notes";

    const originalPath = "People/Gianni Farruggia.md";
    const body = "# Gianni Farruggia\n\nContact notes for Gianni.";
    const hash = await hashContent(body);

    insertContent(store.db, hash, body, now);
    insertDocument(store.db, col, "people/gianni-farruggia.md", originalPath, "Gianni Farruggia", hash, now, now);

    const docid = hash.slice(0, 6);
    const result = findDocumentByDocid(store.db, docid);

    expect(result).not.toBeNull();
    expect(result!.sourcePath).toBe(originalPath);

    // findDocument by virtual path also returns sourcePath
    const doc = findDocument(store.db, `qmd://${col}/people/gianni-farruggia.md`);
    expect("error" in doc).toBe(false);
    if (!("error" in doc)) {
      expect(doc.sourcePath).toBe(originalPath);
    }

    await teardown(store, dbPath, configDir);
  });
});

describe("source_path — schema migration", () => {
  test("createStore on old-schema DB adds source_path column and backfills from path", async () => {
    const dbPath = join(testDir, `migrate-${Date.now()}.sqlite`);
    const configDir = await mkdtemp(join(testDir, "cfg-migrate-"));
    const cfg: CollectionConfig = { collections: {} };
    await writeFile(join(configDir, "index.yml"), YAML.stringify(cfg));
    process.env.QMD_CONFIG_DIR = configDir;

    // Create old-schema DB manually (no source_path column)
    const rawDb: Database = openDatabase(dbPath);
    rawDb.exec(`
      CREATE TABLE IF NOT EXISTS content (
        hash TEXT PRIMARY KEY,
        doc TEXT NOT NULL,
        created_at TEXT NOT NULL
      )
    `);
    rawDb.exec(`
      CREATE TABLE IF NOT EXISTS documents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        collection TEXT NOT NULL,
        path TEXT NOT NULL,
        title TEXT NOT NULL,
        hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        modified_at TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        FOREIGN KEY (hash) REFERENCES content(hash) ON DELETE CASCADE,
        UNIQUE(collection, path)
      )
    `);
    const now = new Date().toISOString();
    rawDb.prepare(`INSERT INTO content (hash, doc, created_at) VALUES (?, ?, ?)`).run("abc123", "# Doc", now);
    rawDb.prepare(`INSERT INTO documents (collection, path, title, hash, created_at, modified_at, active) VALUES (?, ?, ?, ?, ?, ?, 1)`)
      .run("col", "some/path.md", "Doc", "abc123", now, now);
    rawDb.close();

    // Run createStore — should trigger migration
    const store = createStore(dbPath);

    // source_path column now exists
    const cols = store.db.prepare(`PRAGMA table_info(documents)`).all() as { name: string }[];
    expect(cols.some(c => c.name === "source_path")).toBe(true);

    // Backfilled: source_path equals path for migrated rows
    const row = store.db.prepare(`SELECT path, source_path FROM documents WHERE collection = 'col'`).get() as { path: string; source_path: string } | null;
    expect(row).not.toBeNull();
    expect(row!.source_path).toBe(row!.path);

    store.close();
    try { await unlink(dbPath); } catch { /* ignore */ }
    try {
      const { readdir, unlink: u, rmdir: r } = await import("node:fs/promises");
      for (const f of await readdir(configDir)) await u(join(configDir, f));
      await r(configDir);
    } catch { /* ignore */ }
    delete process.env.QMD_CONFIG_DIR;
  });
});

describe("source_path — deactivation by source path", () => {
  test("deactivateDocument targets the correct file by source_path", async () => {
    const { store, dbPath, configDir } = await makeStore();
    const now = new Date().toISOString();
    const col = "docs";

    const sourcePath = "Roadmap 2025.md";
    const body = "# Roadmap 2025\n\nProduct roadmap content.";
    const hash = await hashContent(body);

    insertContent(store.db, hash, body, now);
    insertDocument(store.db, col, "roadmap-2025.md", sourcePath, "Roadmap 2025", hash, now, now);

    // Active before deactivation
    expect(findActiveDocument(store.db, col, sourcePath)).not.toBeNull();

    deactivateDocument(store.db, col, sourcePath);

    // Inactive after deactivation
    expect(findActiveDocument(store.db, col, sourcePath)).toBeNull();

    // getActiveDocumentPaths no longer includes it
    const activePaths = getActiveDocumentPaths(store.db, col);
    expect(activePaths).not.toContain(sourcePath);

    await teardown(store, dbPath, configDir);
  });
});
