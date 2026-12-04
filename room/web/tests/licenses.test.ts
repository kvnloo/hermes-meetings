import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ALLOWED = new Set(["MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC", "MPL-2.0", "0BSD"]);
const root = join(import.meta.dirname, "..");

function prodTree(): Map<string, string> {
  const out = execFileSync("npm", ["ls", "--omit=dev", "--all", "--json", "--long"], { cwd: root, encoding: "utf8", maxBuffer: 64 << 20 });
  const seen = new Map<string, string>();
  const walk = (deps: Record<string, { path?: string; dependencies?: Record<string, unknown> }> | undefined) => {
    for (const [name, d] of Object.entries(deps ?? {})) {
      if (seen.has(name) || !d.path) continue;
      const pkg = JSON.parse(readFileSync(join(d.path, "package.json"), "utf8"));
      const lic = typeof pkg.license === "string" ? pkg.license : pkg.license?.type ?? "UNKNOWN";
      seen.set(name, lic);
      walk(d.dependencies as never);
    }
  };
  walk(JSON.parse(out).dependencies);
  return seen;
}

describe("dependency licences (repo is GPL-3.0-only)", () => {
  const tree = prodTree();
  it("every production dependency is permissive / GPL-compatible", () => {
    const bad = [...tree].filter(([, lic]) => !lic.replace(/[()]/g, "").split(/\s+OR\s+/).some((l) => ALLOWED.has(l.trim())));
    expect(bad).toEqual([]);
    expect(tree.size).toBeGreaterThan(3);
  });
  it("no tldraw SDK in the default dependency tree", () => {
    expect([...tree.keys()].filter((n) => n === "tldraw" || n.startsWith("@tldraw/"))).toEqual([]);
  });
  it("direct dependencies are the decided stack", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    expect(Object.keys(pkg.dependencies).sort()).toEqual(["@xyflow/react", "loro-crdt", "perfect-freehand", "react", "react-dom"]);
    expect(pkg.dependencies["@xyflow/react"]).toMatch(/^\^13\./);
  });
});
