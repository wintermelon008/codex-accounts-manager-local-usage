import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parse } from "smol-toml";

const isolated = ["CODEX_HOME", "CODEX_ACCOUNTS_*", "AIDECK_DATA_DIR", "OPENAI_API_KEY", "CODEX_API_KEY"];

// Keep the server's home private to the server. Do not replace user exclusions.
export async function childPolicy(home: string): Promise<string> {
  const content = await fs.readFile(path.join(home, "config.toml"), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  let previous: unknown;
  try {
    const policy = parse(content)["shell_environment_policy"] as Record<string, unknown> | undefined;
    previous = policy?.["exclude"] ?? [];
    if (!Array.isArray(previous) || !previous.every((item) => typeof item === "string")) throw new Error();
    if (
      Object.keys(policy?.["set"] ?? {}).some((name) =>
        /^(CODEX_HOME$|CODEX_ACCOUNTS_|AIDECK_DATA_DIR$|OPENAI_API_KEY$|CODEX_API_KEY$)/i.test(name)
      )
    )
      throw new Error();
  } catch {
    throw new Error("请检查插件目录的 config.toml，避免在 shell_environment_policy.set 中指定隔离变量。");
  }
  return "shell_environment_policy.exclude=" + JSON.stringify([...new Set([...previous, ...isolated])]);
}
