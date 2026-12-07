"use strict";

const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { resolvePrivateStateRoot } = require("../src/private-state.cjs");
const { resolveTotpConfigFilePath } = require("../src/totp/manager.cjs");

test("Mailbox and 2FAuth resolve into the configured Manager private root", () => {
  const root = path.join(os.tmpdir(), "mailbox-manager", "private");
  assert.equal(
    resolvePrivateStateRoot({ storageUri: { fsPath: path.join(os.tmpdir(), "legacy", "global-storage") }, env: {
      CODEX_ACCOUNTS_PRIVATE_DIR: root
    } }),
    root
  );
  assert.equal(resolveTotpConfigFilePath({ privateRoot: root }), path.join(root, "mailbox-2fauth.json"));
});

test("Mailbox uses the source checkout private directory during extension development", async () => {
  const fs = require("node:fs/promises");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-manager-mailbox-checkout-"));
  try {
    await fs.mkdir(path.join(root, "private"));
    await fs.mkdir(path.join(root, "src"));
    await fs.writeFile(path.join(root, "private", "README.md"), "layout\n");
    await fs.writeFile(path.join(root, "src", "extension.ts"), "export {};\n");
    assert.equal(
      resolvePrivateStateRoot({
        storageUri: { fsPath: "/work/globalStorage/codex-accounts.codex-accounts-mailbox" },
        managerExtensionRoot: root,
        env: {}
      }),
      path.join(root, "private")
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("Mailbox does not use the replaceable installed Manager extension", () => {
  const installed = path.join(os.tmpdir(), "installed");
  const globalStorage = path.join(installed, "data", "User", "globalStorage");
  assert.equal(
    resolvePrivateStateRoot({
      storageUri: { fsPath: path.join(globalStorage, "codex-accounts.codex-accounts-mailbox") },
      managerExtensionRoot: path.join(installed, "extensions", "wintermelon.codex-account-manager-0.1.19-dev"),
      env: {}
    }),
    path.join(globalStorage, "wintermelon.codex-account-manager")
  );
});

test("Mailbox rejects a relative private root", () => {
  assert.throws(
    () => resolvePrivateStateRoot({ storageUri: { fsPath: "/legacy/global-storage" }, env: {
      CODEX_ACCOUNTS_PRIVATE_DIR: "private"
    } }),
    /must be an absolute private directory/u
  );
});
