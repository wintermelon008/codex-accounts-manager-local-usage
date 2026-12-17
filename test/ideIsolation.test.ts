import { afterEach, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { childPolicy } from "../src/codex/childEnvironment";
import { desktopEnvironment } from "../src/utils/codexApp";
import { registerFollowerRouter } from "../src/codex/followerHome";
import { readAuthFile } from "../src/codex/authFile";

const dirs: string[] = [];
async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "manager-isolation-"));
  dirs.push(home);
  registerFollowerRouter({ personal: home, current: () => undefined, select: async () => {} });
  return home;
}
afterEach(async () => {
  registerFollowerRouter(undefined);
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
it("keeps user exclusions while removing inherited Manager paths", async () => {
  const home = await fixture();
  await writeFile(join(home, "config.toml"), '[shell_environment_policy]\nexclude=["MY_SECRET*","CODEX_HOME"]');
  const policy = await childPolicy(home);
  expect(JSON.parse(policy.split("=")[1]!)).toEqual([
    "MY_SECRET*",
    "CODEX_HOME",
    "CODEX_ACCOUNTS_*",
    "AIDECK_DATA_DIR",
    "OPENAI_API_KEY",
    "CODEX_API_KEY"
  ]);
});
it("rejects an explicit override of an isolated variable", async () => {
  const home = await fixture();
  await writeFile(join(home, "config.toml"), '[shell_environment_policy.set]\nCODEX_HOME="bad"');
  await expect(childPolicy(home)).rejects.toThrow("config.toml");
});
it("sanitizes desktop launches without mutating the parent", () => {
  const env = {
    CODEX_HOME: "a",
    CODEX_ACCOUNTS_PRIVATE_DIR: "b",
    OPENAI_API_KEY: "x",
    AIDECK_DATA_DIR: "c",
    PATH: "ok"
  };
  expect(desktopEnvironment(env)).toEqual({ PATH: "ok" });
  expect(env.CODEX_HOME).toBe("a");
});
it("recovers after broken JSON and malformed tokens without deleting the login file", async () => {
  const home = await fixture();
  const file = join(home, "auth.json");
  for (const raw of ["{", '{"tokens":{}}', '{"tokens":{"id_token":"broken","access_token":"broken"}}']) {
    await writeFile(file, raw);
    expect(await readAuthFile()).toBeUndefined();
    expect(await readFile(file, "utf8")).toBe(raw);
  }
  await writeFile(file, '{"tokens":{"id_token":"qa.e30.sig","access_token":"qa.e30.sig"}}');
  expect((await readAuthFile())?.tokens?.access_token).toBe("qa.e30.sig");
});

import { mkdir } from "node:fs/promises";
import { syncPersonalAssets } from "../src/codex/personalAssets";
it("links only personal assets, preserves collisions and ignores system skills", async () => {
  const root = await fixture(),
    desktop = join(root, "桌面 & test"),
    personal = join(root, "ide-home");
  for (const name of ["中文 Skill", ".system", "same"]) {
    const dir = join(desktop, "skills", name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "SKILL.md"), name);
  }
  await mkdir(join(personal, "skills", "same"), { recursive: true });
  await writeFile(join(desktop, "AGENTS.md"), "shared");
  expect(await syncPersonalAssets(desktop, root)).toEqual({ linked: 2, conflicts: ["same"] });
  expect((await syncPersonalAssets(desktop, root)).linked).toBe(0);
  await writeFile(join(desktop, "AGENTS.md"), "changed");
  expect(await readFile(join(personal, "AGENTS.md"), "utf8")).toBe("changed");
  expect(await readFile(join(personal, "skills", "中文 Skill", "SKILL.md"), "utf8")).toBe("中文 Skill");
  await expect(readFile(join(personal, "skills", ".system", "SKILL.md"))).rejects.toThrow();
  await expect(readFile(join(root, "follower-homes", "AGENTS.md"))).rejects.toThrow();
});
