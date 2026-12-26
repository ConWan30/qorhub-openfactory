import crypto from "node:crypto";

/**
 * Deterministic canonical JSON serialization with lexicographically sorted keys.
 * Ensures signing and checking operate on identical UTF-8 byte sequences.
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => canonicalJson(item)).join(",") + "]";
  }
  const keys = Object.keys(value).sort();
  const entries = [];
  for (const key of keys) {
    if (value[key] === undefined) continue;
    entries.push(JSON.stringify(key) + ":" + canonicalJson(value[key]));
  }
  return "{" + entries.join(",") + "}";
}

export function sha256Hex(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), "utf8");
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function computeKeyThumbprint(publicKeyB64) {
  const raw = Buffer.from(String(publicKeyB64), "base64");
  return "qorkey:sha256:" + sha256Hex(raw);
}
