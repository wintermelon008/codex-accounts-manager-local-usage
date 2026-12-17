const test = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { migrate } = require("../runtime/ide-history.cjs");
const join = path.join;
function fixture(t) {
  const base = fs.mkdtempSync(join(require("node:os").tmpdir(), "测试 & IDE ")),
    desktop = join(base, ".codex"),
    personal = join(base, "ide-home");
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  for (const sub of ["sessions", "sqlite"]) fs.mkdirSync(join(desktop, sub), { recursive: true });
  function query(home, file, sql) {
    const db = new DatabaseSync(join(home, file));
    try {
      return sql.startsWith("SELECT") ? db.prepare(sql).all() : db.exec(sql);
    } finally {
      db.close();
    }
  }
  const state = "state_5.sqlite",
    cat = "sqlite/codex.db";
  query(
    desktop,
    state,
    `PRAGMA journal_mode=WAL;
 CREATE TABLE threads(id TEXT PRIMARY KEY,source TEXT,rollout_path TEXT,updated_at INTEGER);
 CREATE TABLE thread_spawn_edges(parent_thread_id TEXT, child_thread_id TEXT PRIMARY KEY);
 INSERT INTO thread_spawn_edges VALUES('a','b');
 INSERT INTO threads VALUES ('a','vscode','',0),('b','subagent','',0),('c','desktop','',0),('d','vscode','',unixepoch());
 UPDATE threads SET rollout_path='${join(desktop, "sessions", "X").slice(0, -1).replaceAll("'", "''")}'||id||'.jsonl'`
  );
  fs.writeFileSync(join(desktop, "sessions/a.jsonl"), "abc");
  fs.writeFileSync(join(desktop, "session_index.jsonl"), '{"id":"a"}\n{"id":"c"}\n');
  query(
    desktop,
    "thread_history_1.sqlite",
    "CREATE TABLE thread_turns(thread_id TEXT PRIMARY KEY); INSERT INTO thread_turns VALUES ('b'),('c')"
  );
  query(
    desktop,
    "turn_metadata_1.sqlite",
    "CREATE TABLE turns(id INTEGER PRIMARY KEY,rollout TEXT); CREATE TABLE facts(turn INTEGER REFERENCES turns(id),fact TEXT); INSERT INTO turns VALUES(1,'a'); INSERT INTO facts VALUES(1,'fact')"
  );
  query(
    desktop,
    cat,
    `CREATE TABLE local_thread_catalog_hosts(host_id TEXT,host_kind TEXT);
 INSERT INTO local_thread_catalog_hosts VALUES('1','local'),('2','remote');
 CREATE TABLE local_thread_catalog(host_id TEXT,thread_id TEXT,source_kind TEXT);
 INSERT INTO local_thread_catalog VALUES ('1','a','vscode'),('2','a','vscode'),('1','c','desktop')`
  );
  const start = (mode, expected) => migrate({ desktop, personal, mode, expected });
  return { start, desktop, personal, query, state, cat };
}
test("copy twice then move, preserve recent, desktop and remote rows", (t) => {
  const { start, desktop, personal, query, state, cat } = fixture(t);
  const p = start("preview");
  assert.equal(p.count, 1);
  assert.equal(p.skipped, 1);
  for (const mode of ["copy", "copy"]) start(mode, p.fingerprint);
  assert.equal(query(personal, "turn_metadata_1.sqlite", "SELECT * FROM facts").length, 1);
  assert.equal(query(desktop, state, "SELECT * FROM threads").length, 4);
  const r = start("move", p.fingerprint);
  assert.equal(query(r.backup, state, "SELECT * FROM threads").length, 4);
  assert.equal(query(personal, state, "SELECT * FROM threads").length, 2);
  assert.equal(query(desktop, state, "SELECT * FROM threads").length, 2);
  assert.equal(query(desktop, cat, "SELECT * FROM local_thread_catalog").length, 2);
  assert.equal(fs.existsSync(join(desktop, "sessions/a.jsonl")), false);
  assert.equal(fs.readFileSync(join(personal, "sessions/a.jsonl"), "utf8"), "abc");
  assert.equal(fs.readFileSync(join(desktop, "session_index.jsonl"), "utf8"), '{"id":"c"}\n');
  query(desktop, cat, "INSERT INTO local_thread_catalog VALUES ('1','a','vscode')");
  const next = start("preview");
  assert.equal(next.stale, 1);
  start("move", next.fingerprint);
  assert.equal(start("preview").stale, 0);
});
test("changes between preview and migration stop removal", (t) => {
  const { start, desktop, query, state } = fixture(t);
  const p = start("preview");
  query(desktop, state, "UPDATE threads SET updated_at=unixepoch() WHERE id='a'");
  assert.throws(() => start("move", p.fingerprint), /范围/);
  assert.equal(query(desktop, state, "SELECT * FROM threads").length, 4);
});
test("different destination content stops removal", (t) => {
  const { start, desktop, personal, query, state } = fixture(t);
  const p = start("preview");
  start("copy", p.fingerprint);
  query(personal, state, "UPDATE threads SET updated_at=100 WHERE id='a'");
  assert.throws(() => start("move", p.fingerprint), /不同内容/);
  assert.equal(query(desktop, state, "SELECT * FROM threads").length, 4);
});

function ownedHistory(t) {
  const { desktop, personal, query, state, cat } = fixture(t);
  query(
    desktop,
    state,
    `ALTER TABLE threads ADD COLUMN creator_user_id TEXT;
 ALTER TABLE threads ADD COLUMN creator_account_id TEXT;
 ALTER TABLE threads ADD COLUMN created_at INTEGER;
 UPDATE threads SET creator_user_id='u',creator_account_id='acct',created_at=2000 WHERE id IN ('a','c','d');
 INSERT INTO threads VALUES('personal','vscode','',0,'u','other',2000),
 ('before','vscode','',0,'u','acct',999),('missing','vscode','',0,NULL,NULL,2000),
 ('after','vscode','',0,'u','acct',4000);`
  );
  const owner = { userId: "u", accountId: "acct", since: 1000000, until: 3000000 };
  const target = join(path.dirname(personal), "follower-homes", "abc");
  const run = (mode, expected) => migrate({ desktop, personal: target, owner, mode, expected });
  return { desktop, target, query, state, cat, run };
}
test("upgrade moves only the matched follower tree and protects private, recent and ambiguous sessions", (t) => {
  const { desktop, target, query, state, cat, run } = ownedHistory(t);
  const p = run("preview");
  assert.equal(p.count, 1);
  assert.equal(p.skipped, 1);
  const r = run("move", p.fingerprint);
  assert.deepEqual(
    query(target, state, "SELECT id FROM threads ORDER BY id").map((x) => x.id),
    ["a", "b"]
  );
  assert.equal(query(desktop, state, "SELECT * FROM threads").length, 6);
  assert.equal(query(desktop, cat, "SELECT * FROM local_thread_catalog").length, 2);
  assert.equal(query(r.backup, state, "SELECT * FROM threads").length, 8);
  assert.equal(run("preview").count, 0);
});
test("upgrade leaves locked and mixed-owner trees in place", (t) => {
  const { desktop, query, state, run } = ownedHistory(t);
  const locks = join(desktop, "thread-writer-locks");
  fs.mkdirSync(locks);
  fs.writeFileSync(join(locks, "b.lock"), "");
  assert.equal(run("preview").count, 0);
  fs.unlinkSync(join(locks, "b.lock"));
  query(desktop, state, "UPDATE threads SET creator_user_id='someone' WHERE id='b'");
  assert.equal(run("preview").count, 0);
});
