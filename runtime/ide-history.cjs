// Runs off the VS Code extension host. Only local IDE threads and their own
// subagents are eligible. Never replace an existing conversation.
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID, createHash } = require("node:crypto");
const { parentPort, workerData } = require("node:worker_threads");
const sources = {
  s: "state_5.sqlite",
  h: "thread_history_1.sqlite",
  m: "turn_metadata_1.sqlite",
  cat: "sqlite/codex.db",
  prefs: ".codex-global-state.sqlite"
};
const indexFile = "session_index.jsonl";
function safe(base, rel) {
  if (!rel || path.isAbsolute(rel) || rel.split(/[\\/]/).includes("..")) throw Error("无效的历史路径");
  let p = base;
  for (const part of ["", ...rel.split(path.sep)]) {
    p = path.join(p, part);
    if (fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error("历史目录或文件存在链接，已停止");
  }
  return p;
}
function ensure(p) {
  fs.mkdirSync(p, { recursive: true, mode: 0o700 });
}
function digest(p) {
  const fd = fs.openSync(p, "r"),
    hash = createHash("sha256"),
    buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    for (let n; (n = fs.readSync(fd, buffer, 0, buffer.length, null)); ) hash.update(buffer.subarray(0, n));
    return hash.digest("hex");
  } finally {
    fs.closeSync(fd);
  }
}
function saveCopy(file, to) {
  ensure(path.dirname(to));
  if (!fs.existsSync(to)) fs.copyFileSync(file, to, fs.constants.COPYFILE_EXCL);
  if (digest(file) !== digest(to)) throw Error("历史文件内容冲突，保留原件");
}
function index(base) {
  const file = safe(base, indexFile);
  const data = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const rows = data
    .split(/\r?\n/)
    .filter((x) => x.trim())
    .map((line) => ({ line, id: JSON.parse(line).id }));
  return { file, data, rows };
}
function updateIndex(old, rows) {
  const data = rows.map((x) => x.line + "\n").join("");
  if (data === old.data) return;
  const tmp = old.file + "." + randomUUID();
  try {
    fs.writeFileSync(tmp, data, { flag: "wx", mode: 0o600 });
    if ((fs.existsSync(old.file) ? fs.readFileSync(old.file, "utf8") : "") !== old.data)
      throw Error("历史索引正在更新");
    fs.renameSync(tmp, old.file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
function migrate({ desktop, personal, mode, expected, owner }) {
  if (
    owner &&
    (!owner.userId ||
      !owner.accountId ||
      !Number.isSafeInteger(owner.since) ||
      owner.since <= 0 ||
      !Number.isSafeInteger(owner.until) ||
      owner.until < owner.since)
  )
    throw Error("缺少从账号归属信息");
  const move = mode === "move",
    preview = mode === "preview";
  if (!["copy", "preview", "move"].includes(mode)) throw Error("无效操作");
  let DatabaseSync;
  try {
    ({ DatabaseSync } = require("node:sqlite"));
  } catch {
    throw Error("请升级 VS Code 至支持 node:sqlite 的版本");
  }
  if (!fs.existsSync(safe(desktop, sources.s))) return { count: 0, stale: 0, skipped: 0 };
  ensure(personal);
  if (!path.relative(fs.realpathSync(desktop), fs.realpathSync(personal))) throw Error("插件与桌面目录相同");
  const db = new DatabaseSync(":memory:");
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const table = (a, t) => one("SELECT 1 FROM " + a + ".sqlite_master WHERE type='table' AND name=?", t);
  const present = [],
    versions = new Map();
  let backup;
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON");
    for (const [a, name] of Object.entries(sources)) {
      const from = safe(desktop, name);
      if (!fs.existsSync(from)) continue;
      run("ATTACH ? AS " + a, from);
      present.push(a);
      if (["s", "h", "m"].includes(a)) {
        const to = safe(personal, name);
        if (fs.existsSync(to)) {
          const x = fs.statSync(from, { bigint: true }),
            y = fs.statSync(to, { bigint: true });
          if (x.ino && x.ino === y.ino && x.dev === y.dev) throw Error("数据库仍共享");
        }
        run("ATTACH ? AS d" + a, preview && !fs.existsSync(to) ? ":memory:" : to);
      }
    }
    if (move) {
      const folder = safe(owner ? path.dirname(path.dirname(personal)) : path.dirname(personal), "history-backups");
      backup = path.join(folder, randomUUID());
      ensure(backup);
      for (const a of present) {
        versions.set(a, one("PRAGMA " + a + ".data_version").data_version);
        const to = path.join(backup, sources[a]);
        ensure(path.dirname(to));
        run("VACUUM " + a + " INTO ?", to);
      }
    }
    db.exec(preview ? "BEGIN" : "BEGIN IMMEDIATE");
    for (const [a, v] of versions)
      if (one("PRAGMA " + a + ".data_version").data_version !== v)
        throw Error("备份期间历史已变化，请关闭桌面端后重试");
    const edges = table("s", "thread_spawn_edges");
    const fields = all("PRAGMA s.table_info(threads)").map((c) => c.name);
    let scope = "";
    if (owner) {
      if (!["creator_user_id", "creator_account_id", "created_at", "updated_at"].every((c) => fields.includes(c)))
        return { count: 0, skipped: 0, stale: 0, unidentified: true };
      db.exec("CREATE TEMP TABLE identity(user_id TEXT,account_id TEXT,since INTEGER,until_ms INTEGER)");
      run("INSERT INTO identity VALUES(?,?,?,?)", owner.userId, owner.accountId, owner.since, owner.until);
      scope =
        " AND creator_user_id=(SELECT user_id FROM identity) AND creator_account_id=(SELECT account_id FROM identity) AND created_at*1000 BETWEEN (SELECT since FROM identity) AND (SELECT until_ms FROM identity)";
    }
    const recent = fields.includes("updated_at") ? "updated_at>=unixepoch()-900" : "0";
    db.exec(`CREATE TEMP TABLE tree AS WITH RECURSIVE tree(root,id) AS (
      SELECT id,id FROM s.threads WHERE source='vscode'${scope}
      ${edges ? "UNION SELECT root,e.child_thread_id FROM s.thread_spawn_edges e JOIN tree ON e.parent_thread_id=tree.id JOIN s.threads t ON t.id=e.child_thread_id WHERE t.source LIKE '%subagent%'" : ""})
      SELECT * FROM tree;
      CREATE INDEX tree_id ON tree(id);
      CREATE TEMP TABLE blocked AS SELECT root FROM tree JOIN s.threads USING(id) WHERE ${recent};
      ${
        owner
          ? `INSERT INTO blocked SELECT root FROM tree JOIN s.threads USING(id),identity
        WHERE (NULLIF(creator_user_id,'') IS NOT NULL AND creator_user_id<>identity.user_id)
        OR (NULLIF(creator_account_id,'') IS NOT NULL AND creator_account_id<>identity.account_id)
        OR updated_at IS NULL;`
          : ""
      }
      CREATE TEMP TABLE keep AS SELECT DISTINCT id FROM tree WHERE root NOT IN (SELECT root FROM blocked);
      CREATE UNIQUE INDEX keep_id ON keep(id);
      CREATE TEMP TABLE cleared(id TEXT PRIMARY KEY);`);
    if (owner) {
      for (const { id, root } of all("SELECT tree.* FROM tree JOIN keep USING(id)")) {
        if (!/^[a-z0-9_-]+$/i.test(id)) throw Error("无效的会话标识");
        if (fs.existsSync(safe(desktop, path.join("thread-writer-locks", id + ".lock"))))
          run("DELETE FROM keep WHERE id IN (SELECT id FROM tree WHERE root=?)", root);
      }
    }
    db.exec("INSERT INTO cleared SELECT id FROM s.threads WHERE source='vscode' AND id IN keep");
    const catalog = present.includes("cat") && table("cat", "local_thread_catalog");
    const local = "host_id IN (SELECT host_id FROM cat.local_thread_catalog_hosts WHERE host_kind='local')";
    if (!owner && catalog && table("ds", "threads"))
      db.exec(
        `INSERT OR IGNORE INTO cleared SELECT thread_id FROM cat.local_thread_catalog WHERE ${local} AND source_kind='vscode' AND thread_id IN (SELECT id FROM ds.threads WHERE source='vscode') AND thread_id NOT IN (SELECT id FROM s.threads)`
      );
    const count = one("SELECT count(*) n FROM s.threads WHERE source='vscode' AND id IN keep").n;
    const stale = one("SELECT count(*) n FROM cleared").n - count;
    const skipped = one("SELECT count(DISTINCT root) n FROM tree").n - count;
    const fingerprint = createHash("sha256")
      .update(JSON.stringify(all("SELECT id FROM cleared ORDER BY id")))
      .digest("hex");
    const result = { count, stale, skipped, fingerprint, backup };
    if (preview) return result;
    if (expected !== fingerprint) throw Error("待迁移范围已变化，请重新预览");
    if (
      edges &&
      one("SELECT 1 FROM s.thread_spawn_edges WHERE (parent_thread_id IN keep) != (child_thread_id IN keep) LIMIT 1")
    )
      throw Error("子任务关联到迁移范围外的会话，保留原件");
    const ids = new Set(all("SELECT id FROM keep UNION SELECT id FROM cleared").map((x) => x.id));
    const old = index(desktop),
      dest = index(personal);
    if (move && old.data) saveCopy(old.file, path.join(backup, indexFile));
    const files = [];
    const relativeRollout = (file) => {
      if (process.platform === "win32" && file.startsWith("\\\\?\\")) file = file.slice(4);
      if (!path.isAbsolute(file)) throw Error("会话文件路径不是绝对路径");
      return path.relative(desktop, file);
    };
    for (const { id, rollout_path: file } of all("SELECT id,rollout_path FROM s.threads WHERE id IN keep")) {
      const rel = relativeRollout(file);
      if (!["sessions", "archived_sessions"].includes(rel.split(path.sep)[0]) || !rel.endsWith(".jsonl"))
        throw Error("无法确认历史文件归属");
      const from = safe(desktop, rel),
        to = safe(personal, rel);
      if (fs.existsSync(from)) {
        if (one("SELECT 1 FROM s.threads WHERE rollout_path=? AND id NOT IN keep", file))
          throw Error("多个会话共用历史文件");
        if (move) saveCopy(from, path.join(backup, rel));
        saveCopy(from, to);
        files.push({ from, to, rel });
      } else if (
        !present.includes("h") ||
        !table("h", "thread_turns") ||
        !one("SELECT 1 FROM h.thread_turns WHERE thread_id=?", id)
      ) {
        throw Error("缺少会话正文，保留原件");
      }
    }
    // Bootstrap empty homes with the installed local schema, never copy other rows.
    for (const a of present.filter((a) => ["s", "h", "m"].includes(a))) {
      bootstrapDatabase(a, { one, all, table, db });
    }
    const deletes = [];
    const columns = (a, t) => all("PRAGMA " + a + ".table_info(" + t + ")").map((x) => x.name);
    function transfer(a, t, where, transform = {}) {
      if (!present.includes(a) || !table(a, t)) return;
      const src = a + "." + t,
        dst = "d" + src;
      const cols = columns(a, t);
      if (JSON.stringify(cols) !== JSON.stringify(columns("d" + a, t)))
        throw Error("两端数据库版本不一致，请先更新 Codex");
      const projection = cols
        .map((c) => (Object.hasOwn(transform, c) ? transform[c] : '"' + c.replaceAll('"', '""') + '"'))
        .join(",");
      const query = "SELECT " + projection + " FROM " + src + " WHERE " + where;
      db.exec("INSERT OR IGNORE INTO " + dst + " " + query + " EXCEPT SELECT * FROM " + dst);
      if (one(query + " EXCEPT SELECT * FROM " + dst + " LIMIT 1"))
        throw Error("插件中已有不同内容，保留原件 (" + t + ")");
      deletes.unshift("DELETE FROM " + src + " WHERE " + where);
    }
    db.exec("CREATE TEMP TABLE paths(id TEXT PRIMARY KEY,target TEXT)");
    for (const r of all("SELECT id,rollout_path FROM s.threads WHERE id IN keep"))
      run("INSERT INTO paths VALUES(?,?)", r.id, path.join(personal, relativeRollout(r.rollout_path)));
    transfer("s", "threads", "id IN keep", {
      rollout_path: "(SELECT target FROM paths WHERE paths.id=s.threads.id)",
      project_id: "NULL",
      thread_section_id: "NULL"
    });
    for (const t of ["thread_dynamic_tools", "thread_read_receipts", "thread_attachments", "guardian_review_feedback"])
      transfer("s", t, "thread_id IN keep");
    transfer("s", "session_model_ids", "session_id IN keep");
    transfer("s", "thread_spawn_edges", "parent_thread_id IN keep AND child_thread_id IN keep");
    for (const t of ["thread_turns", "thread_items", "thread_realtime_items", "thread_history_projection_state"])
      transfer("h", t, "thread_id IN keep");
    if (present.includes("m") && table("m", "turns")) {
      db.exec(
        "CREATE TEMP TABLE mapping AS SELECT id AS old_id,coalesce((SELECT max(id) FROM dm.turns),0)+row_number() OVER (ORDER BY id) AS new_id FROM m.turns WHERE rollout IN keep"
      );
      const match = columns("m", "turns")
        .filter((c) => c !== "id")
        .map((c) => 'a."' + c + '" IS b."' + c + '"')
        .join(" AND ");
      db.exec(
        "UPDATE mapping SET new_id=coalesce((SELECT b.id FROM m.turns a JOIN dm.turns b ON " +
          match +
          " WHERE a.id=old_id),new_id)"
      );
      transfer("m", "turns", "rollout IN keep", { id: "(SELECT new_id FROM mapping WHERE old_id=m.turns.id)" });
      transfer("m", "facts", "turn IN (SELECT old_id FROM mapping)", {
        turn: "(SELECT new_id FROM mapping WHERE old_id=m.facts.turn)"
      });
    }
    const prior = new Set(dest.rows.map((x) => x.id));
    const added = old.rows.filter((x) => ids.has(x.id) && !prior.has(x.id));
    db.exec("COMMIT");
    if (added.length) updateIndex(dest, dest.rows.concat(added));
    if (move) {
      db.exec("BEGIN IMMEDIATE");
      for (const [a, v] of versions)
        if (one("PRAGMA " + a + ".data_version").data_version !== v) throw Error("迁移期间历史已变化，保留原件");
      for (const { from, to, rel } of files)
        if (digest(from) !== digest(to) || digest(from) !== digest(path.join(backup, rel))) throw Error("会话正在写入");
      for (const sql of deletes) db.exec(sql);
      if (catalog) {
        const filter = local + " AND thread_id IN cleared";
        if (
          table("cat", "local_thread_catalog_scan_entries") &&
          columns("cat", "local_thread_catalog_scan_entries").includes("host_id") &&
          columns("cat", "local_thread_catalog_scan_entries").includes("thread_id")
        )
          db.exec("DELETE FROM cat.local_thread_catalog_scan_entries WHERE " + filter);
        db.exec("DELETE FROM cat.local_thread_catalog WHERE source_kind='vscode' AND " + filter);
        if (table("cat", "local_thread_catalog_metadata"))
          db.exec("UPDATE cat.local_thread_catalog_metadata SET catalog_revision=catalog_revision+1");
      }
      if (present.includes("prefs") && table("prefs", "settings"))
        db.exec(
          "DELETE FROM prefs.settings WHERE key='desktop-last-route-v1' AND EXISTS (SELECT 1 FROM cleared WHERE instr(value,id)>0)"
        );
      if ((fs.existsSync(old.file) ? fs.readFileSync(old.file, "utf8") : "") !== old.data)
        throw Error("桌面索引正在更新");
      db.exec("COMMIT");
      if (old.rows.some((x) => ids.has(x.id)))
        updateIndex(
          old,
          old.rows.filter((x) => !ids.has(x.id))
        );
      for (const { from, to } of files) {
        if (digest(from) !== digest(to)) throw Error("会话文件发生变化，未移出该文件");
        fs.unlinkSync(from);
      }
    }
    return result;
  } catch (error) {
    if (backup) throw Error(error.message + " · 备份目录 " + backup);
    throw error;
  } finally {
    db.close();
  }
}
function bootstrapDatabase(a, { one, all, table, db }) {
  if (one("SELECT 1 FROM d" + a + ".sqlite_master WHERE type='table'")) return;
  for (const { sql, type } of all(
    "SELECT sql,type FROM " +
      a +
      ".sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type='table' DESC,type"
  )) {
    const prefix = /^CREATE (?:UNIQUE )?(?:TABLE|INDEX|TRIGGER|VIEW) /i;
    if (!prefix.test(sql)) throw Error("未知数据库结构 " + type);
    db.exec(sql.replace(prefix, (p) => p + "d" + a + "."));
  }
  for (const t of ["_sqlx_migrations", "backfill_state", "rollout_migration_state"])
    if (table(a, t)) db.exec("INSERT INTO d" + a + "." + t + " SELECT * FROM " + a + "." + t);
}
module.exports = { migrate, safe, ensure, index, updateIndex, sources, bootstrapDatabase };
if (parentPort && workerData?.ideHistory) {
  const result = migrate(workerData);
  if (workerData.owner && workerData.mode === "preview" && result.count) {
    parentPort.postMessage(migrate({ ...workerData, mode: "move", expected: result.fingerprint }));
  } else parentPort.postMessage(result);
}
