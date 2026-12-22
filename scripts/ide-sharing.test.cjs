const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { DatabaseSync } = require("node:sqlite");
const { manage } = require("../runtime/ide-sharing.cjs");

function fixture(t) {
  const root = fs.mkdtempSync(join(tmpdir(), "manager-share-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const a = "personal",
    b = "a".repeat(64) + ":" + "b".repeat(64),
    c = "c".repeat(64) + ":" + "d".repeat(64);
  const homes = {
    [a]: join(root, "ide-home"),
    [b]: join(root, "follower-homes", b.slice(0, 64)),
    [c]: join(root, "follower-homes", c.slice(0, 64))
  };
  const state = "state_5.sqlite",
    history = "thread_history_1.sqlite";
  function sql(k, file, query, ...args) {
    const db = new DatabaseSync(join(homes[k], file));
    try {
      if (query.startsWith("SELECT")) return db.prepare(query).all(...args);
      if (!args.length) return db.exec(query);
      return db.prepare(query).run(...args);
    } finally {
      db.close();
    }
  }
  const rollout = (k) => join(homes[k], "sessions", "chat.jsonl");
  fs.mkdirSync(join(homes[a], "sessions"), { recursive: true });
  fs.writeFileSync(rollout(a), '{"type":"session_meta","payload":{"id":"chat"}}\n');
  fs.writeFileSync(join(homes[a], "auth.json"), "private");
  fs.writeFileSync(join(homes[a], "session_index.jsonl"), '{"id":"chat"}\n{"id":"other"}\n');
  sql(
    a,
    state,
    "PRAGMA journal_mode=WAL; CREATE TABLE threads(id TEXT PRIMARY KEY,source TEXT,title TEXT,rollout_path TEXT,updated_at INT,project_id TEXT); INSERT INTO threads VALUES ('other','vscode','other','',0,NULL),('child','subagent','child','',0,NULL),('remote','desktop','desktop','',0,NULL)"
  );
  sql(a, state, "INSERT INTO threads VALUES ('chat','vscode','Test',?,unixepoch(),'local')", rollout(a));
  sql(
    a,
    history,
    "CREATE TABLE thread_turns(thread_id TEXT, turn INTEGER, body TEXT, PRIMARY KEY(thread_id,turn)); INSERT INTO thread_turns VALUES ('chat',1,'hi'), ('other',1,'private')"
  );
  const run = (mode, opts = {}) =>
    manage({ root, allowed: [a, b, c], key: a, id: "chat", mode, previous: [], ...opts });
  return { a, b, c, root, run, homes, state, history, sql, rollout };
}

test("shares one active IDE conversation between three environments, both ways, and detaches", (t) => {
  const { a, b, c, run, homes, state, history, sql, rollout, root } = fixture(t);
  assert.deepEqual(
    run("list").map((t) => t.id),
    ["chat", "other"]
  );
  run("set", { targets: [b, c] });
  for (const k of [b, c]) {
    assert.equal(sql(k, state, "SELECT * FROM threads").length, 1);
    assert.equal(sql(k, state, "SELECT * FROM threads")[0].rollout_path, rollout(k));
    assert.equal(sql(k, history, "SELECT * FROM thread_turns").length, 1);
    assert.equal(fs.readFileSync(join(homes[k], "session_index.jsonl"), "utf8"), '{"id":"chat"}\n');
    assert.equal(fs.existsSync(join(homes[k], "auth.json")), false);
    assert.equal(fs.readFileSync(rollout(k), "utf8"), fs.readFileSync(rollout(a), "utf8"));
  }
  fs.appendFileSync(rollout(b), '{"message":"from b"}\n');
  sql(b, history, "INSERT INTO thread_turns VALUES ('chat',2,'from b')");
  assert.deepEqual(run("sync").errors, []);
  for (const k of [a, c]) {
    assert.equal(sql(k, history, "SELECT * FROM thread_turns WHERE turn=2")[0].body, "from b");
    assert.match(fs.readFileSync(rollout(k), "utf8"), /from b/);
  }
  fs.appendFileSync(rollout(a), '{"message":"from a"}\n');
  assert.deepEqual(run("sync").errors, []);
  assert.match(fs.readFileSync(rollout(b), "utf8"), /from a/);
  assert.equal(sql(a, history, "SELECT * FROM thread_turns WHERE thread_id='other'")[0].body, "private");
  assert.ok(
    JSON.parse(fs.readFileSync(join(root, "ide-thread-shares.json"))).ignored.some(
      (r) => r.profile === "personal" && r.start === 2 && r.end === 2
    )
  );
  run("set", { targets: [b], previous: [a, b, c] });
  fs.appendFileSync(rollout(b), '{"message":"only ab"}\n');
  assert.deepEqual(run("sync").errors, []);
  assert.doesNotMatch(fs.readFileSync(rollout(c), "utf8"), /only ab/);
  run("set", { key: b, targets: [], previous: [a, b] });
  fs.appendFileSync(rollout(a), '{"message":"only a"}\n');
  assert.deepEqual(run("sync").errors, []);
  assert.doesNotMatch(fs.readFileSync(rollout(b), "utf8"), /"only a"/);
});

test("preserves independent revisions and stops on unauthorized profiles", (t) => {
  const { a, b, c, run, rollout } = fixture(t);
  assert.throws(() => run("set", { targets: ["../desktop"] }));
  assert.throws(() => run("set", { id: "remote", targets: [b] }));
  run("set", { targets: [b, c] });
  fs.appendFileSync(rollout(b), '{"message":"B"}\n');
  fs.appendFileSync(rollout(a), '{"message":"A"}\n');
  assert.match(run("sync").errors[0], /分别续写/);
  assert.doesNotMatch(fs.readFileSync(rollout(a), "utf8"), /message.*B/);
  assert.doesNotMatch(fs.readFileSync(rollout(c), "utf8"), /message/);
  run("set", { targets: [], previous: [a, b, c] });
  assert.throws(() => run("set", { targets: [b] }), /不同内容/);
});

test("syncs a SQLite-only thread without a rollout, stops when pairing is revoked", (t) => {
  const { a, b, run, history, sql, rollout } = fixture(t);
  fs.unlinkSync(rollout(a));
  run("set", { targets: [b] });
  sql(b, history, "INSERT INTO thread_turns VALUES ('chat',2,'reply')");
  assert.deepEqual(run("sync").errors, []);
  assert.equal(sql(a, history, "SELECT * FROM thread_turns WHERE turn=2")[0].body, "reply");
  sql(a, history, "INSERT INTO thread_turns VALUES ('chat',3,'private')");
  run("sync", { allowed: [a, b.slice(0, 65) + "f".repeat(64)] });
  assert.equal(sql(b, history, "SELECT * FROM thread_turns WHERE turn=3").length, 0);
});

test("rejects a linked profile or a transcript outside its profile", (t) => {
  const { a, b, root, run, homes, state, sql } = fixture(t);
  fs.mkdirSync(join(root, "follower-homes"));
  fs.symlinkSync(homes[a], homes[b], "junction");
  assert.throws(() => run("set", { targets: [b] }), /链接/);
  fs.unlinkSync(homes[b]);
  sql(a, state, "UPDATE threads SET rollout_path=? WHERE id='chat'", join(root, "sessions", "bad.jsonl"));
  assert.throws(() => run("set", { targets: [b] }), /对话文件/);
});
