import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DASH = path.join(ROOT, "dashboard");

describe("read-only factory dashboard", () => {
  it("ships a static viewer with sample gate output", () => {
    const html = fs.readFileSync(path.join(DASH, "index.html"), "utf8");
    assert.match(html, /READ-ONLY VIEWER/);
    assert.match(html, /DOES NOT VERIFY SIGNATURES/);
    assert.match(html, /sample-data\.js/);

    const bundle = JSON.parse(fs.readFileSync(path.join(DASH, "data", "factory.json"), "utf8"));
    assert.equal(bundle.schema_version, "qorhub-factory/dashboard-bundle/v1");
    assert.ok(bundle.releases.length >= 4);
    const statuses = bundle.releases.map((release) => release.decision.decision);
    assert.ok(statuses.includes("PASS"));
    assert.ok(statuses.includes("BLOCKED"));
    assert.ok(
      bundle.releases.some((release) =>
        (release.decision.reason_codes || []).some((code) => code.includes("TREE_DRIFT"))
      )
    );
  });
});
