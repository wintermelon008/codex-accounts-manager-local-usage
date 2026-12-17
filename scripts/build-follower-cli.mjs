import { execFileSync } from "node:child_process";
execFileSync(
  "go",
  [
    "build",
    "-trimpath",
    "-ldflags=-s -w -H=windowsgui",
    "-o",
    "runtime/follower-amd64.exe",
    "scripts/follower-cli/main.go"
  ],
  { stdio: "inherit", env: { ...process.env, GOOS: "windows", GOARCH: "amd64", CGO_ENABLED: "0" } }
);
