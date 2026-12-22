// Runs in a worker under the Manager's per-host conversation lock.
const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { parentPort, workerData } = require("node:worker_threads");
const { safe, ensure, index, updateIndex, sources, bootstrapDatabase } = require("./ide-history.cjs");
const { execFileSync } = require("node:child_process");
let DatabaseSync;
try {
  ({ DatabaseSync } = require("node:sqlite"));
} catch {
  throw Error("请升级 VS Code 至支持 node:sqlite 的版本");
}

const registryName = "ide-thread-shares.json";
const validId = (id) => typeof id === "string" && /^[a-z0-9_-]{1,128}$/i.test(id);
const history = ["thread_turns", "thread_items", "thread_realtime_items"];
const quote = (name) => '"' + name.replaceAll('"', '""') + '"';
function profile(root, key) {
  if (key === "personal") return safe(root, "ide-home");
  if (!/^[a-f0-9]{64}:[a-f0-9]{64}$/.test(key)) throw Error("账号环境无效");
  return safe(root, path.join("follower-homes", key.split(":")[0]));
}

function open(home, dest, action) {
  const db = new DatabaseSync(":memory:");
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const table = (alias, t) => one("SELECT 1 FROM " + alias + ".sqlite_master WHERE type='table' AND name=?", t);
  const query = { db, all, one, table };
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=2500; PRAGMA foreign_keys=ON");
    for (const a of ["s", "h"]) {
      const file = safe(home, sources[a]);
      if (!fs.existsSync(file) && a === "s") throw Error("找不到原对话数据库");
      const from = fs.existsSync(file) ? file : ":memory:";
      db.prepare("ATTACH ? AS " + a).run(from);
      if (dest) {
        const target = safe(dest, sources[a]);
        if (fs.existsSync(target) && fs.statSync(target).nlink !== 1) throw Error("目标数据库存在硬链接");
        db.prepare("ATTACH ? AS d" + a).run(from === ":memory:" && !fs.existsSync(target) ? ":memory:" : target);
      }
    }
    db.exec(dest ? "BEGIN IMMEDIATE" : "BEGIN");
    if (dest) for (const a of ["s", "h"]) bootstrapDatabase(a, query);
    return action(query);
  } finally {
    db.close();
  }
}

function list(home) {
  if (!fs.existsSync(safe(home, sources.s))) return [];
  return open(home, null, ({ all, table }) => {
    if (!table("s", "threads")) return [];
    const fields = new Set(all("PRAGMA s.table_info(threads)").map((c) => c.name));
    const columns = ["id", "title", "updated_at", "archived", "cwd"].filter((c) => fields.has(c));
    return all(
      "SELECT " +
        columns.join(",") +
        " FROM s.threads WHERE source='vscode' ORDER BY " +
        (fields.has("updated_at") ? "updated_at" : "id") +
        " DESC"
    ).filter((t) => validId(t.id));
  });
}

// Hash only the selected conversation, excluding read receipts and window-local
// state. Timestamps alone cannot distinguish two writers continuing offline.
function snapshot(q, home, id, prefix = "") {
  const { db, one, table } = q;
  const row = one("SELECT source,rollout_path FROM " + prefix + "s.threads WHERE id=?", id);
  if (!row) return;
  if (row.source !== "vscode") throw Error("只能分享本机 VS Code 对话");
  let file = row.rollout_path;
  if (process.platform === "win32" && file.startsWith("\\\\?\\")) file = file.slice(4);
  if (!path.isAbsolute(file)) throw Error("无效的对话路径");
  const rel = path.relative(home, file);
  if (!["sessions", "archived_sessions"].includes(rel.split(path.sep)[0]) || !rel.endsWith(".jsonl"))
    throw Error("对话文件不在本机插件环境内");
  const from = safe(home, rel);
  if (one("SELECT 1 FROM " + prefix + "s.threads WHERE rollout_path=? AND id<>?", row.rollout_path, id))
    throw Error("多个对话共用同一文件");
  const hash = createHash("sha256");
  let lines = 0,
    bytes = 0,
    rows = 0;
  if (fs.existsSync(from)) {
    const stat = fs.statSync(from);
    if (!stat.isFile() || stat.nlink !== 1) throw Error("对话文件不是独立文件");
    const fd = fs.openSync(from, "r"),
      buffer = Buffer.allocUnsafe(1024 * 1024);
    try {
      let last;
      for (let n; (n = fs.readSync(fd, buffer, 0, buffer.length, null)); ) {
        if (!bytes) {
          const end = buffer.subarray(0, n).indexOf(10);
          if (end >= 0) {
            const event = JSON.parse(buffer.toString("utf8", 0, end));
            if (event.type === "session_meta" && event.payload?.id && event.payload.id !== id)
              throw Error("对话文件与所选对话不匹配");
          }
        }
        hash.update(buffer.subarray(0, n));
        for (let i = 0; i < n; i++) if (buffer[i] === 10) lines++;
        bytes += n;
        last = buffer[n - 1];
      }
      if (bytes && last !== 10) throw Error("对话仍在写入，稍后会重试");
    } finally {
      fs.closeSync(fd);
    }
  }
  for (const t of history) {
    if (!table(prefix + "h", t)) continue;
    const stmt = db.prepare("SELECT * FROM " + prefix + "h." + t + " WHERE thread_id=?");
    stmt.setReadBigInts(true);
    const hashes = [];
    for (const item of stmt.iterate(id)) {
      hashes.push(
        createHash("sha256")
          .update(
            JSON.stringify(item, (_, v) => {
              // Hash binary history in place. Serializing a SQLite blob as
              // millions of numeric object keys can stall a large share.
              if (v instanceof Uint8Array) return { blob: createHash("sha256").update(v).digest("hex") };
              return typeof v === "bigint" ? String(v) : v;
            })
          )
          .digest("hex")
      );
      rows++;
    }
    if (hashes.length) hash.update(t).update(hashes.sort().join(""));
  }
  if (!bytes && !rows) throw Error("对话正文不可用");
  return { revision: hash.digest("hex"), rel, from, lines, bytes, rows };
}

function inspect(home, id) {
  if (!fs.existsSync(safe(home, sources.s))) return;
  return open(home, null, (q) => snapshot(q, home, id));
}

function transfer(q, id, target, exists) {
  const { db, all, table } = q;
  const columns = (a, t) => all("PRAGMA " + a + ".table_info(" + t + ")").map((c) => c.name);
  const check = (a, t) => {
    const cols = columns(a, t);
    if (JSON.stringify(cols) !== JSON.stringify(columns("d" + a, t)))
      throw Error("两端数据库版本不一致，请先更新 Codex");
    return cols;
  };
  const cols = check("s", "threads");
  if (!exists) {
    const projection = cols.map((c) =>
      c === "rollout_path" ? "?" : ["project_id", "thread_section_id"].includes(c) ? "NULL" : quote(c)
    );
    db.prepare("INSERT INTO ds.threads SELECT " + projection.join(",") + " FROM s.threads WHERE id=?").run(target, id);
  } else {
    const changes = ["updated_at", "updated_at_ms", "tokens_used", "title", "model", "reasoning_effort"].filter((c) =>
      cols.includes(c)
    );
    if (changes.length) {
      const names = changes.join(",");
      db.prepare(
        "UPDATE ds.threads SET (" + names + ")=(SELECT " + names + " FROM s.threads WHERE id=?) WHERE id=?"
      ).run(id, id);
    }
  }
  // No credentials, preferences, unrelated threads, children, or local usage
  // metadata. Keep the same thread and turn IDs for resume on either side.
  for (const [a, tables] of [
    ["s", ["thread_dynamic_tools", "thread_attachments", "session_model_ids"]],
    ["h", [...history, "thread_history_projection_state"]]
  ]) {
    for (const t of tables) {
      if (!table(a, t)) continue;
      check(a, t);
      const where = t === "session_model_ids" ? "session_id=?" : "thread_id=?";
      if (exists && a === "s") continue;
      if (exists) db.prepare("DELETE FROM d" + a + "." + t + " WHERE " + where).run(id);
      db.prepare("INSERT INTO d" + a + "." + t + " SELECT * FROM " + a + "." + t + " WHERE " + where).run(id);
    }
  }
}

// Probe a destination writer lock without deleting it or interrupting a
// running turn. An abandoned lock file alone is not evidence of a writer.
function checkDestination(home, id) {
  const file = safe(home, path.join("thread-writer-locks", id + ".lock"));
  if (!fs.existsSync(file)) return;
  const options = { timeout: 3000, stdio: "ignore", windowsHide: true };
  try {
    if (process.platform === "win32") {
      execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          '$ErrorActionPreference="Stop"; [IO.File]::Open($env:MANAGER_CHECK_LOCK,"Open","ReadWrite","None").Dispose()'
        ],
        { ...options, env: { ...process.env, MANAGER_CHECK_LOCK: file } }
      );
    } else if (process.platform === "darwin") {
      execFileSync(
        "/usr/bin/perl",
        ["-e", 'open(my $f,"+<",$ARGV[0]) or exit 1; flock($f,6) or exit 1', file],
        options
      );
    } else {
      execFileSync("flock", ["-n", file, "true"], options);
    }
  } catch {
    throw Error("目标对话正在使用或无法确认写入状态。请关闭该对话，稍后会自动重试已建立的分享。");
  }
}

function publish(home, dest, id, revision, base) {
  checkDestination(dest, id);
  ensure(dest);
  return open(home, dest, (q) => {
    const src = snapshot(q, home, id);
    const old = snapshot(q, dest, id, "d");
    if (src?.revision !== revision || old?.revision !== base) throw Error("对话已变化，请重试");
    if (old && (old.bytes > src.bytes || old.rows > src.rows)) throw Error("对话记录缩短，已保留两端内容");
    const target = old?.from ?? safe(dest, src.rel);
    if (!old && (fs.existsSync(target) || q.one("SELECT 1 FROM ds.threads WHERE rollout_path=?", target)))
      throw Error("目标已有同名文件，未覆盖");
    const sidebar = index(dest);
    const added = sidebar.rows.some((x) => x.id === id) ? [] : index(home).rows.filter((x) => x.id === id);
    const temp = target + "." + randomUUID();
    const backup = temp + ".previous";
    let replaced = false;
    try {
      q.db.exec("PRAGMA defer_foreign_keys=ON");
      transfer(q, id, target, Boolean(old));
      if (src.bytes) {
        ensure(path.dirname(target));
        fs.copyFileSync(src.from, temp, fs.constants.COPYFILE_EXCL);
        fs.chmodSync(temp, 0o600);
        if (!old?.bytes) {
          fs.linkSync(temp, target);
          fs.unlinkSync(temp);
        } else {
          // Refuse to overwrite an independently edited transcript, including
          // a writer racing the SQLite transaction.
          const a = fs.openSync(target, "r"),
            b = fs.openSync(temp, "r");
          try {
            const x = Buffer.allocUnsafe(1024 * 1024),
              y = Buffer.allocUnsafe(x.length);
            for (let n; (n = fs.readSync(a, x, 0, x.length, null)); ) {
              if (fs.readSync(b, y, 0, n, null) !== n || !x.subarray(0, n).equals(y.subarray(0, n)))
                throw Error("两端已分别续写，已保留各自记录");
            }
          } finally {
            fs.closeSync(a);
            fs.closeSync(b);
          }
          if (fs.statSync(target).size !== old.bytes) throw Error("目标对话仍在写入");
          fs.linkSync(target, backup);
          fs.renameSync(temp, target);
        }
        replaced = true;
      }
      if (snapshot(q, dest, id, "d")?.revision !== revision) throw Error("对话仍在更新，已暂停同步");
      q.db.exec("COMMIT");
    } catch (e) {
      if (replaced) {
        if (fs.existsSync(backup)) fs.renameSync(backup, target);
        else fs.unlinkSync(target);
      }
      throw e;
    } finally {
      fs.rmSync(temp, { force: true });
      fs.rmSync(backup, { force: true });
    }
    if (added.length) {
      try {
        updateIndex(sidebar, sidebar.rows.concat(added));
      } catch {
        return { start: (old?.lines ?? 0) + 1, end: src.lines, indexPending: true };
      }
    }
    return { start: (old?.lines ?? 0) + 1, end: src.lines };
  });
}

function manage({ root, allowed, mode, key, id, targets, previous }) {
  const registry = safe(root, registryName);
  const raw = fs.existsSync(registry) ? fs.readFileSync(registry, "utf8") : "";
  const state = raw ? JSON.parse(raw) : { links: [], ignored: [] };
  if (!Array.isArray(state.links) || !Array.isArray(state.ignored)) throw Error("分享记录无效");
  const save = () => {
    const temp = registry + "." + randomUUID();
    try {
      fs.writeFileSync(temp, JSON.stringify(state), { flag: "wx", mode: 0o600 });
      fs.renameSync(temp, registry);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  };
  // Avoid re-reading long transcripts on every timer in every window. Take
  // the stamp before inspection so concurrent writes cause another pass.
  function stamp(copies, paths) {
    if (!paths || copies.length !== paths.length) return;
    const hash = createHash("sha256");
    for (const [i, item] of copies.entries()) {
      hash.update(item.key);
      for (const rel of [paths[i], sources.s, sources.s + "-wal", sources.h, sources.h + "-wal"]) {
        const info = fs.statSync(safe(item.home, rel), { throwIfNoEntry: false, bigint: true });
        hash.update(info ? [info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":") : "-");
      }
    }
    return hash.digest("hex");
  }
  function sync(link, keys) {
    if (!validId(link.id)) throw Error("对话标识无效");
    const copies = keys.map((k) => ({ key: k, home: profile(root, k) }));
    const before = stamp(copies, link.paths);
    if (mode === "sync" && before && link.stamp === before) return;
    for (const item of copies) {
      item.current = inspect(item.home, link.id);
      if (link.members.includes(item.key) && !item.current) throw Error("某个环境缺少这条对话，已暂停同步");
    }
    const revisions = new Set(
      copies
        .filter((x) => link.members.includes(x.key))
        .map((x) => x.current.revision)
        .filter((r) => r !== link.revision)
    );
    if (revisions.size > 1) throw Error("多个环境分别续写了同一条对话，已保留各自记录。可在分享设置中停止同步。");
    const revision = revisions.values().next().value ?? link.revision;
    const source = copies.find((x) => x.current?.revision === revision);
    if (!source) throw Error("未找到可用的原对话");
    for (const item of copies) {
      if (!link.members.includes(item.key) && item.current && item.current.revision !== revision)
        throw Error("目标环境已有不同内容，未覆盖");
    }
    for (const item of copies) {
      if (item.current?.revision === revision) continue;
      const range = publish(source.home, item.home, link.id, revision, item.current?.revision);
      if (range.start <= range.end) {
        const profile = item.key.split(":")[0];
        const adjacent = state.ignored.find(
          (x) => x.id === link.id && x.profile === profile && x.end + 1 === range.start
        );
        if (adjacent) adjacent.end = range.end;
        else state.ignored.push({ id: link.id, profile, start: range.start, end: range.end });
        save();
      }
      if (range.indexPending) throw Error("对话已写入，侧栏索引正忙，请重新打开目标窗口。");
    }
    link.paths = copies.map((x) => x.current?.rel ?? source.current.rel);
    link.stamp = before;
    link.revision = revision;
    link.members = keys;
  }
  const active = new Set(allowed);
  if (mode === "sync") {
    const errors = [];
    for (const link of state.links) {
      const keys = link.members.filter((k) => active.has(k));
      if (keys.length < 2) continue;
      try {
        sync(link, keys);
      } catch (e) {
        errors.push(e.message);
      }
    }
    if (JSON.stringify(state) !== raw && raw) save();
    return { errors, empty: !state.links.length };
  }
  if (!active.has(key)) throw Error("该环境已不可用");
  if (mode === "list") {
    const groups = new Map(state.links.map((link) => [link.id, link.members]));
    return list(profile(root, key)).map((t) => ({ ...t, members: groups.get(t.id) ?? [] }));
  }
  if (mode !== "set" || !validId(id)) throw Error("无效的分享操作");
  const link = state.links.find((x) => x.id === id);
  if (JSON.stringify(link?.members ?? []) !== JSON.stringify(previous)) throw Error("分享范围已经改变，请重新选择");
  if (link && !link.members.includes(key)) throw Error("同一标识已用于另一组对话，未覆盖");
  const keys = [...new Set([key, ...targets])];
  if (keys.some((k) => !active.has(k))) throw Error("账号环境已变化，请重新选择");
  if (keys.length === 1) {
    state.links = state.links.filter((x) => x.id !== id);
  } else {
    const group = link ?? { id, members: [key] };
    sync(group, keys);
    if (!link) state.links.push(group);
  }
  save();
}

module.exports = { manage };
if (parentPort && workerData?.ideSharing) parentPort.postMessage(manage(workerData));
