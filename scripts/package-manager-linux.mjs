import { execFileSync } from "node:child_process";
import { copyFile, chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import * as path from "node:path";

const nodeRoot = process.env.MANAGER_BUNDLED_NODE_ROOT;
if (!nodeRoot || !path.isAbsolute(nodeRoot)) {
  throw new Error("Set MANAGER_BUNDLED_NODE_ROOT to an extracted Node.js distribution");
}
const node = path.join(nodeRoot, "bin", "node");
const target = JSON.parse(
  execFileSync(node, ["-p", "JSON.stringify([process.platform, process.arch, process.versions.node])"], {
    encoding: "utf8"
  })
);
const [platform, arch, nodeVersion] = target;
if (platform !== "linux" || !["x64", "arm64"].includes(arch) || Number(nodeVersion.split(".")[0]) < 20) {
  throw new Error("A Linux x64 or arm64 Node 20+ distribution is required");
}

const { version } = JSON.parse(await readFile("package.json", "utf8"));
const timestamp = new Date().toISOString().replaceAll(/[^\dTZ]/gu, "");
const manifest = path.resolve("out/runtime/daemon-package.json");
const bin = path.resolve("out/runtime/bin");
await mkdir(bin, { recursive: true });
try {
  await copyFile(node, path.join(bin, "node"));
  await chmod(path.join(bin, "node"), 0o755);
  await copyFile(path.join(nodeRoot, "LICENSE"), path.join(bin, "node-LICENSE"));
  await writeFile(manifest, JSON.stringify({ build: version + "-" + timestamp, platform, arch, nodeVersion }));
  execFileSync(
    path.resolve("node_modules/.bin/vsce"),
    ["package", "--target", "linux-" + arch, ...process.argv.slice(2)],
    { stdio: "inherit" }
  );
} finally {
  await rm(manifest, { force: true });
  await rm(path.join(bin, "node"), { force: true });
  await rm(path.join(bin, "node-LICENSE"), { force: true });
}
