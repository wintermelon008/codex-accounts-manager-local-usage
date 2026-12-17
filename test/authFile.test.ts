import { readFile, rm, writeFile } from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import { clearAuthFileIf, getAuthJsonPath } from "../src/codex/authFile";
import type { CodexAuthFile } from "../src/core/types";

const { security } = vi.hoisted(() => ({ security: vi.fn() }));
vi.mock("child_process", () => ({
  execFile: Object.assign(vi.fn(), {
    [Symbol.for("nodejs.util.promisify.custom")]: async (_command: string, args: readonly string[]) => ({
      stdout: security(args)
    })
  })
}));

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const auth = (accountId: string) => JSON.stringify({ OPENAI_API_KEY: null, tokens: { account_id: accountId } });
const matches = (value: CodexAuthFile) => value.tokens?.account_id === "shared";

afterEach(async () => {
  Object.defineProperty(process, "platform", platform);
  security.mockReset();
  await rm(getAuthJsonPath(), { force: true });
});

it("removes the matching Codex auth file on Windows and preserves another login", async () => {
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  await writeFile(getAuthJsonPath(), auth("personal"));
  await clearAuthFileIf(matches);
  expect(await readFile(getAuthJsonPath(), "utf8")).toBe(auth("personal"));

  await writeFile(getAuthJsonPath(), auth("shared"));
  await clearAuthFileIf(matches);
  await clearAuthFileIf(matches);
  await expect(readFile(getAuthJsonPath())).rejects.toMatchObject({ code: "ENOENT" });
  expect(security).not.toHaveBeenCalled();
});

it("checks the macOS Keychain identity separately from auth.json", async () => {
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  await writeFile(getAuthJsonPath(), auth("personal"));
  security.mockReturnValueOnce(auth("shared"));
  await clearAuthFileIf(matches);
  expect(await readFile(getAuthJsonPath(), "utf8")).toBe(auth("personal"));
  expect(security.mock.calls.map(([args]) => args[0])).toEqual(["find-generic-password", "delete-generic-password"]);

  security.mockClear().mockReturnValueOnce(auth("personal"));
  await writeFile(getAuthJsonPath(), auth("shared"));
  await clearAuthFileIf(matches);
  await expect(readFile(getAuthJsonPath())).rejects.toMatchObject({ code: "ENOENT" });
  expect(security.mock.calls.map(([args]) => args[0])).toEqual(["find-generic-password"]);

  security.mockImplementationOnce(() => {
    throw Object.assign(new Error("Item missing"), { code: 44 });
  });
  await expect(clearAuthFileIf(matches)).resolves.toBeUndefined();
});

it("checks the macOS Keychain even when auth.json contains incomplete JSON", async () => {
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  await writeFile(getAuthJsonPath(), "{");
  security.mockReturnValueOnce(auth("shared"));

  await clearAuthFileIf(matches);

  expect(await readFile(getAuthJsonPath(), "utf8")).toBe("{");
  expect(security.mock.calls.map(([args]) => args[0])).toEqual(["find-generic-password", "delete-generic-password"]);
});

it("cleans the legacy desktop Keychain entry separately from the plugin login", async () => {
  const { clearStoredLogin } = await import("../src/codex/authFile");
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const { createHash } = await import("node:crypto");
  const desktop = await fs.mkdtemp(path.join(path.dirname(getAuthJsonPath()), "桌面 profile "));
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  await writeFile(getAuthJsonPath(), auth("plugin"));
  await writeFile(path.join(desktop, "auth.json"), auth("personal"));
  security.mockReturnValueOnce(auth("shared"));
  expect(await clearStoredLogin(desktop, matches)).toBe(true);
  expect(await readFile(getAuthJsonPath(), "utf8")).toBe(auth("plugin"));
  expect(await readFile(path.join(desktop, "auth.json"), "utf8")).toBe(auth("personal"));
  const account =
    "cli|" +
    createHash("sha256")
      .update(await fs.realpath(desktop))
      .digest("hex")
      .slice(0, 16);
  expect(security).toHaveBeenCalledWith(["delete-generic-password", "-s", "Codex Auth", "-a", account]);
});
