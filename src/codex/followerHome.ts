import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { CodexAccountRecord, CodexTokens } from "../core/types";

export function isFollower(account?: Pick<CodexAccountRecord, "credentialSync">): boolean {
  return account?.credentialSync?.role === "follower";
}

export function followerHome(root: string, id: string): string {
  return path.join(root, "follower-homes", createHash("sha256").update(id).digest("hex"));
}

// The VS Code host owns routing. A daemon can refresh a profile, but cannot
// select a different CLI on behalf of an open editor.
export type FollowerRouter = {
  personal?: string;
  current: () => string | undefined;
  select: (home?: string) => Promise<void>;
};
let router: FollowerRouter | undefined;
export function registerFollowerRouter(value: FollowerRouter | undefined): void {
  router = value;
}
export function personalIdeHome(): string | undefined {
  return router?.personal;
}
export function activeFollowerHome(): string | undefined {
  return router?.current();
}
export async function selectFollowerHome(home?: string): Promise<void> {
  if (home && !router) throw new Error("Select a follower account in a local VS Code window.");
  await router?.select(home);
}

export async function writePrivateFile(file: string, data: string, mode = 0o600): Promise<void> {
  const temp = file + "." + randomUUID();
  try {
    await fs.writeFile(temp, data, { mode, flag: "wx" });
    await fs.rename(temp, file);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

export async function writeFollowerAuth(home: string, tokens: CodexTokens): Promise<void> {
  for (const dir of [path.dirname(home), home]) {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    if (!(await fs.lstat(dir)).isDirectory()) throw new Error("Invalid follower directory");
  }
  // No default auth metadata, desktop keychain entry or refresh token.
  await writePrivateFile(
    path.join(home, "auth.json"),
    JSON.stringify({
      OPENAI_API_KEY: null,
      tokens: {
        id_token: tokens.idToken,
        access_token: tokens.accessToken,
        refresh_token: "",
        account_id: tokens.accountId
      },
      last_refresh: new Date().toISOString()
    })
  );
}

export function posixFollowerCli(home: string, cli: string, follower: boolean, policy: string): string {
  const quote = (s: string): string => "'" + s.replaceAll("'", "'\\''") + "'";
  return [
    "#!/bin/sh",
    "set -eu",
    ...(follower ? ["unset OPENAI_API_KEY CODEX_API_KEY"] : []),
    "export CODEX_HOME=" + quote(home),
    ...(follower ? ['[ -f "$CODEX_HOME/auth.json" ] || exit 1'] : []),
    'for arg in "$@"; do',
    '  if [ "$arg" = app-server ]; then set -- "$@" -c ' + quote(policy) + "; break; fi",
    "done",
    "exec " + quote(cli) + ' "$@"',
    ""
  ].join("\n");
}
