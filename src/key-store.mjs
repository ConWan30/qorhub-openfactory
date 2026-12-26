import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { computeKeyThumbprint } from "./canonical.mjs";

export const DEFAULT_KEY_DIR = path.join(os.homedir(), ".qorhub-keys");

const EXPLICIT_SCRUB_KEYS = new Set([
  "QORHUB_KEY_DIR",
  "QORHUB_KEY_FILE",
  "QORHUB_SK_B64",
  "QORHUB_PRIVATE_KEY",
  "QORHUB_PRIVATE_KEY_B64",
  "QORHUB_SECRET",
]);

const SCRUB_PATTERN = /^QORHUB_(KEY|SK|PRIVATE|SECRET|TOKEN)/i;

export function validateSeatName(seat) {
  if (!seat || typeof seat !== "string" || !/^[a-zA-Z0-9._-]+$/.test(seat)) {
    throw new Error(`Invalid seat name "${seat}": use only [a-zA-Z0-9._-]`);
  }
  return seat;
}

/**
 * Strips all QorHub signing key variables from the child agent environment
 * so wrapped coding agents cannot read key locations or secret values from env.
 */
export function scrubAgentEnv(baseEnv = process.env) {
  const clean = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (EXPLICIT_SCRUB_KEYS.has(k) || SCRUB_PATTERN.test(k)) {
      continue;
    }
    clean[k] = v;
  }
  return clean;
}

export function resolveKeyDir(explicitKeyDir) {
  return explicitKeyDir || process.env.QORHUB_KEY_DIR || DEFAULT_KEY_DIR;
}

export function saveSeatKey(seat, keypair, explicitKeyDir) {
  validateSeatName(seat);
  const keyDir = resolveKeyDir(explicitKeyDir);
  fs.mkdirSync(keyDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(keyDir, 0o700);
  const keyPath = path.join(keyDir, `${seat}.json`);
  const record = {
    seat,
    algorithm: keypair.algorithm,
    key_thumbprint: keypair.key_thumbprint,
    public_key_b64: keypair.public_key_b64,
    private_key_b64: keypair.private_key_b64,
    public_key_bytes: keypair.public_key_bytes,
    created_utc: new Date().toISOString(),
  };
  fs.writeFileSync(keyPath, JSON.stringify(record, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.chmodSync(keyPath, 0o600);
  return {
    keyPath,
    seat,
    key_thumbprint: record.key_thumbprint,
    public_key_b64: record.public_key_b64,
  };
}

export function loadSeatKey(seat, explicitKeyDir) {
  validateSeatName(seat);
  const keyDir = resolveKeyDir(explicitKeyDir);
  const keyPath = path.join(keyDir, `${seat}.json`);
  if (!fs.existsSync(keyPath)) {
    throw new Error(`Signing key not found for seat "${seat}" at ${keyPath}`);
  }
  const stat = fs.statSync(keyPath);
  if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
    throw new Error(
      `Insecure key file permissions on ${keyPath} (mode ${(stat.mode & 0o777).toString(8)}): expected 0600`
    );
  }
  const parsed = JSON.parse(fs.readFileSync(keyPath, "utf8"));
  if (
    parsed.algorithm !== "ml-dsa-65" ||
    !parsed.public_key_b64 ||
    !parsed.private_key_b64
  ) {
    throw new Error(`Malformed key file for seat "${seat}" at ${keyPath}`);
  }
  const computed = computeKeyThumbprint(parsed.public_key_b64);
  if (parsed.key_thumbprint && parsed.key_thumbprint !== computed) {
    throw new Error(`Key thumbprint mismatch in ${keyPath}`);
  }
  return {
    seat,
    algorithm: "ml-dsa-65",
    public_key_b64: parsed.public_key_b64,
    private_key_b64: parsed.private_key_b64,
    key_thumbprint: computed,
  };
}
