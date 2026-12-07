import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveDashboardTheme } from "../webview-src/dashboard/theme";

const dashboardStyles = fs.readFileSync(path.join(process.cwd(), "media", "webview", "quotaSummary.css"), "utf8")
  .replaceAll("\r\n", "\n");

function classList(...classes: string[]) {
  return {
    contains: (value: string) => classes.includes(value)
  };
}

describe("resolveDashboardTheme", () => {
  it("uses explicit theme preferences first", () => {
    expect(resolveDashboardTheme("light", classList("vscode-dark"), false)).toBe("light");
    expect(resolveDashboardTheme("dark", classList("vscode-light"), true)).toBe("dark");
  });

  it("follows VS Code body classes before the system fallback", () => {
    expect(resolveDashboardTheme("auto", classList("vscode-dark"), true)).toBe("dark");
    expect(resolveDashboardTheme("auto", classList("vscode-light"), false)).toBe("light");
    expect(resolveDashboardTheme("auto", classList("vscode-high-contrast"), true)).toBe("dark");
  });

  it("falls back to system media only when VS Code classes are unavailable", () => {
    expect(resolveDashboardTheme("auto", classList(), true)).toBe("light");
    expect(resolveDashboardTheme("auto", classList(), false)).toBe("dark");
  });
});

describe("dashboard native select theme", () => {
  it("keeps every dropdown option readable in dark and light themes", () => {
    expect(dashboardStyles).toContain("select {\n  color-scheme: dark;\n}");
    expect(dashboardStyles).toContain(
      "select option,\nselect optgroup {\n  background-color: var(--bg-surface);\n  color: var(--text-primary);\n}"
    );
    expect(dashboardStyles).toContain(
      'html[data-theme="light"] select,\nhtml[data-theme="auto"] body.vscode-light select {\n  color-scheme: light;\n}'
    );
    expect(dashboardStyles).not.toContain(".settings-select option {\n  color: #111827;\n}");
  });
});
