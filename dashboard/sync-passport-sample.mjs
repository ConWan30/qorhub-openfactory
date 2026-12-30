#!/usr/bin/env node
/**
 * Copy the real CLI passport bundle into the static dashboard data files.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE = path.join(ROOT, "demo", "passport", "bundle.json");
const OUT_DIR = path.join(ROOT, "dashboard", "data");

export function syncPassportSample() {
  const bundle = JSON.parse(fs.readFileSync(SOURCE, "utf8"));
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, "passport.json"), JSON.stringify(bundle, null, 2) + "\n");
  fs.writeFileSync(
    path.join(OUT_DIR, "passport-data.js"),
    "window.QORHUB_PASSPORT_DATA = " + JSON.stringify(bundle) + ";\n"
  );
  return bundle;
}

const isDirect =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) {
  const bundle = syncPassportSample();
  process.stdout.write(
    JSON.stringify(
      {
        agents: Object.keys(bundle.passports || {}),
        stamps: (bundle.stamps || []).length,
      },
      null,
      2
    ) + "\n"
  );
}
