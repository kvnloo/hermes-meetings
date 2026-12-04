#!/usr/bin/env node
// Renders the add-on manifest and static-hosting headers from environment variables.
// It writes files and nothing else: no network, no Google Cloud calls.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const here = import.meta.dirname;

export function render(env) {
  const base = httpsUrl("ADDON_BASE_URL", env.ADDON_BASE_URL);
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  const room = httpsUrl("VITE_ROOM_URL", env.VITE_ROOM_URL);
  const name = (env.ADDON_NAME || "Hermes Room").trim();
  if (name.length > 50 || /["\\\n]/.test(name) || /\b(google|meet|gmail|workspace)\b/i.test(name)) {
    throw new Error("ADDON_NAME must be at most 50 plain characters without Google product names");
  }
  const ancestors = env.FRAME_ANCESTORS || "https://meet.google.com";
  if (/[;\n,]/.test(ancestors)) throw new Error("FRAME_ANCESTORS must be a space-separated source list");
  const values = {
    ADDON_NAME: name,
    ADDON_BASE_URL: base.href,
    ADDON_ORIGIN: base.origin,
    ROOM_ORIGIN: room.origin,
    FRAME_ANCESTORS: ancestors,
  };
  const fill = (file) =>
    readFileSync(join(here, file), "utf8").replace(/\{\{(\w+)\}\}/g, (_, key) => {
      if (!(key in values)) throw new Error(`unknown placeholder ${key}`);
      return values[key];
    });
  const manifest = JSON.parse(fill("manifest.template.json"));
  manifest.addOns.meet.web.addOnOrigins = [...new Set(manifest.addOns.meet.web.addOnOrigins)];
  return { manifest, headers: fill("headers.template") };
}

function httpsUrl(name, raw) {
  if (!raw) throw new Error(`${name} is required (see deploy/project.env.example)`);
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.search || url.hash || url.username || url.password) {
    throw new Error(`${name} must be a plain https URL`);
  }
  return url;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const out = resolve(process.argv[2] ?? join(here, "out"));
  try {
    const { manifest, headers } = render(process.env);
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
    writeFileSync(join(out, "_headers"), headers);
    console.log(`wrote ${join(out, "manifest.json")} and ${join(out, "_headers")}`);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
