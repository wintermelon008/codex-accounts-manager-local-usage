import { rm } from "node:fs/promises";
import type { CodexTokens } from "../core/types";
import * as path from "node:path";
import { lock } from "proper-lockfile";
import { activeIdeHome, registerFollowerRouter, writeFollowerAuth } from "../codex/followerHome";
import { selectedIdeHome, isFollowerDirectory } from "../codex/ideCli";

// Follow the editor's selector across upgrades and switches. The daemon never
// installs a launcher or chooses a login on behalf of a connected editor.
export function observeIdeLogin(root: string): void {
  const current = () => {
    const profile = selectedIdeHome(root);
    return profile && isFollowerDirectory(root, profile) ? profile : undefined;
  };
  registerFollowerRouter({
    get personal() {
      return selectedIdeHome(root) ? path.join(root, "ide-home") : undefined;
    },
    current,
    async select(home) {
      if (home || current()) throw new Error("Switch follower accounts in the connected VS Code window.");
    },
    refresh: (home, tokens) => update(home, tokens),
    revoke: (home) => update(home)
  });

  async function update(home: string, tokens?: CodexTokens): Promise<void> {
    const release = await lock(path.join(root, "ide-cli"), {
      realpath: false,
      retries: { retries: 20, minTimeout: 25, maxTimeout: 150 }
    });
    try {
      const target = activeIdeHome();
      if (!target || current() !== home) return;
      if (tokens) await writeFollowerAuth(target, tokens);
      else await rm(path.join(target, "auth.json"), { force: true });
    } finally {
      await release();
    }
  }
}
