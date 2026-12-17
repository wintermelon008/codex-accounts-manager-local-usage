import * as fs from "node:fs/promises";
import * as path from "node:path";

async function stat(file: string) {
  return fs.lstat(file, { bigint: true }).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e;
    return undefined;
  });
}

export async function syncPersonalAssets(desktop: string, root: string, windows = process.platform === "win32") {
  const personal = path.join(root, "ide-home");
  const skills = path.join(personal, "skills");
  const source = path.join(desktop, "skills");
  const conflicts: string[] = [];
  let linked = 0;
  for (const dir of [personal, skills]) {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    if (!(await stat(dir))?.isDirectory()) throw new Error("个人配置目录不能是链接");
  }
  if (path.resolve(desktop) === path.resolve(personal)) throw new Error("桌面与插件目录相同");
  const link = async (from: string, to: string, directory: boolean) => {
    const name = path.basename(to);
    try {
      const origin = await stat(from);
      if (!origin || !(directory ? origin.isDirectory() : origin.isFile())) return;
      const existing = await stat(to);
      if (existing) {
        const target = await fs.stat(to, { bigint: true });
        if (target.ino !== 0n && target.ino === origin.ino && target.dev === origin.dev) return;
        conflicts.push(name);
        return;
      }
      if (directory) await fs.symlink(from, to, windows ? "junction" : "dir");
      else {
        try {
          await fs.symlink(from, to, "file");
        } catch (e) {
          if (!windows || !["EPERM", "EACCES", "ENOSYS"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
          // Same-volume NTFS hard links need no Developer Mode.
          await fs.link(from, to);
        }
      }
      linked++;
    } catch {
      conflicts.push(name);
    }
  };
  await link(path.join(desktop, "AGENTS.md"), path.join(personal, "AGENTS.md"), false);
  if ((await stat(source))?.isDirectory()) {
    for (const entry of await fs.readdir(source, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const from = path.join(source, entry.name);
      if ((await stat(path.join(from, "SKILL.md")))?.isFile()) await link(from, path.join(skills, entry.name), true);
    }
  }
  return { linked, conflicts };
}
