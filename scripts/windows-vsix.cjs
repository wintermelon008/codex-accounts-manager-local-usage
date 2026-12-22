// Run in the Windows CI job after extracting the exact packaged VSIX.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { join } = require("node:path");
const { spawnSync } = require("node:child_process");
assert.equal(process.platform + "-" + process.arch, "win32-x64");
const root = process.argv[2];
const runtime = join(root, "extension", "runtime");
assert.deepEqual(
  fs.readdirSync(runtime).filter((name) => /^follower-.*\.exe$/i.test(name)),
  ["follower-amd64.exe"]
);
const exe = join(runtime, "follower-amd64.exe");
const pe = fs.readFileSync(exe);
assert.equal(pe.readUInt16LE(pe.readUInt32LE(0x3c) + 4), 0x8664);
const script = join(root, "probe.cjs");
fs.writeFileSync(
  script,
  `
const env=process.env;
console.log(JSON.stringify({home:env.CODEX_HOME, key:env.OPENAI_API_KEY,manager:env.CODEX_ACCOUNTS_PRIVATE_DIR, args:process.argv.slice(2)}));
process.exitCode=23;
`
);
for (const name of ["ide-home", "a".repeat(64), "b".repeat(64)]) {
  const home = join(root, name),
    cli = join(home, "codex-ide-v3.exe");
  fs.mkdirSync(home);
  fs.copyFileSync(exe, cli);
  fs.writeFileSync(join(home, "cli-path"), process.execPath);
  fs.writeFileSync(join(home, "child-policy"), 'shell_environment_policy.exclude=["CODEX_HOME"]');
  const run = () =>
    spawnSync(cli, [script, "app-server", "中文 空格 &"], {
      encoding: "utf8",
      timeout: 15000,
      env: {
        ...process.env,
        OPENAI_API_KEY: "test-only",
        CODEX_ACCOUNTS_PRIVATE_DIR: "test-only",
        CODEX_HOME: "desktop"
      }
    });
  if (name !== "ide-home") {
    const inactive = run();
    assert.match(inactive.stderr, /Inactive Codex profile/);
    fs.writeFileSync(join(home, "auth.json"), "{}");
  }
  const child = run();
  assert.equal(child.status, 23, child.stderr || String(child.error));
  const output = JSON.parse(child.stdout);
  assert.equal(output.home, home);
  assert.equal(output.manager, undefined);
  assert.equal(output.key, name === "ide-home" ? "test-only" : undefined);
  const expected = ["app-server", "中文 空格 &", "-c", 'shell_environment_policy.exclude=["CODEX_HOME"]'];
  if (name !== "ide-home") expected.push("-c", 'cli_auth_credentials_store="file"');
  assert.deepEqual(output.args, expected);
}
console.log(
  "Verified packaged x64 launcher, personal profile, two isolated followers, argument and exit code forwarding"
);
