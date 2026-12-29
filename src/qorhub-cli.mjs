import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { computeKeyThumbprint } from "./canonical.mjs";

export function resolveQorhubBin(explicitBin) {
  if (explicitBin) return explicitBin;
  if (process.env.QORHUB_BIN) return process.env.QORHUB_BIN;
  const homeBin = path.join(os.homedir(), ".local", "bin", "qorhub");
  if (fs.existsSync(homeBin)) return homeBin;
  return "qorhub";
}

export function qorhubKeygen(opts = {}) {
  const bin = resolveQorhubBin(opts.qorhubBin);
  const raw = execFileSync(bin, ["keygen"], {
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
  });
  const parsed = JSON.parse(raw);
  if (parsed.algorithm !== "ml-dsa-65" || !parsed.public_key_b64 || !parsed.private_key_b64) {
    throw new Error("Unexpected output from qorhub keygen");
  }
  const expectedThumbprint = computeKeyThumbprint(parsed.public_key_b64);
  if (parsed.key_thumbprint !== expectedThumbprint) {
    throw new Error("Key thumbprint mismatch from qorhub keygen");
  }
  return parsed;
}

export function qorhubSign(payloadBytes, privateKeyB64, opts = {}) {
  const bin = resolveQorhubBin(opts.qorhubBin);
  // execFileSync errors include the command line, which carries the secret.
  let parsed;
  try {
    const raw = execFileSync(bin, ["sign", "--sk-b64", privateKeyB64], {
      input: Buffer.isBuffer(payloadBytes) ? payloadBytes : Buffer.from(String(payloadBytes), "utf8"),
      encoding: "utf8",
      stdio: "pipe",
      maxBuffer: 16 * 1024 * 1024,
    });
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("QorHub signing failed. Check the CLI installation and seat key.");
  }
  if (parsed.algorithm !== "ml-dsa-65" || !parsed.signature_b64) {
    throw new Error("Unexpected output from qorhub sign");
  }
  return parsed;
}

export function qorhubCheck(payloadBytes, publicKeyB64, signatureB64, opts = {}) {
  const bin = resolveQorhubBin(opts.qorhubBin);
  if (!publicKeyB64 || !signatureB64) {
    return { valid: false, algorithm: "ml-dsa-65", error: "missing_public_key_or_signature" };
  }
  try {
    const raw = execFileSync(
      bin,
      ["check", "--pk-b64", publicKeyB64, "--sig-b64", signatureB64],
      {
        input: Buffer.isBuffer(payloadBytes)
          ? payloadBytes
          : Buffer.from(String(payloadBytes), "utf8"),
        encoding: "utf8",
        maxBuffer: 1024 * 1024,
      }
    );
    const parsed = JSON.parse(raw);
    return {
      valid: parsed.valid === true && parsed.algorithm === "ml-dsa-65",
      algorithm: parsed.algorithm || "ml-dsa-65",
    };
  } catch (err) {
    return {
      valid: false,
      algorithm: "ml-dsa-65",
      error: err.message || "signature_check_failed",
    };
  }
}
