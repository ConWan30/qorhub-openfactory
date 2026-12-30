import { canonicalJson, computeKeyThumbprint, sha256Hex } from "./canonical.mjs";
import { qorhubCheck, qorhubSign } from "./qorhub-cli.mjs";

export const RECEIPT_SCHEMA_V1 = "qorhub-openfactory/receipt/v1";
export const RECEIPT_SCHEMA_V2 = "qorhub-openfactory/receipt/v2";
export const ENVELOPE_SCHEMA_V1 = "qorhub-openfactory/envelope/v1";
export const INTOTO_STATEMENT_V1 = "https://in-toto.io/Statement/v1";
export const PREDICATE_TYPE_V1 =
  "https://qorhub.dev/attestation/openfactory-agent-work/v1";
export const DSSE_PAYLOAD_TYPE = "application/vnd.in-toto+json";

export const KNOWN_MODEL_VENDORS = {
  claude: "anthropic",
  anthropic: "anthropic",
  codex: "openai",
  gpt: "openai",
  openai: "openai",
  gemini: "google",
  google: "google",
};

export function normalizeToken(value) {
  if (value === undefined || value === null) return null;
  const token = String(value).trim().toLowerCase();
  return token.length > 0 ? token : null;
}

export function inferVendorFromFamily(family) {
  const normalized = normalizeToken(family);
  return normalized ? KNOWN_MODEL_VENDORS[normalized] || null : null;
}

export function normalizeModelIdentity(input = {}) {
  const family = normalizeToken(input.family ?? input.model_family);
  if (!family) return null;
  const vendor =
    normalizeToken(input.vendor ?? input.model_vendor) ||
    inferVendorFromFamily(family);
  const name = input.name ?? input.model_name;
  const identity = { family, vendor: vendor || null };
  if (name !== undefined && name !== null && String(name).trim() !== "") {
    identity.name = String(name).trim();
  }
  return identity;
}

export function extractModelIdentity(payload) {
  if (!payload || typeof payload !== "object") return null;
  if (payload.predicate && payload.predicate.model) {
    return normalizeModelIdentity(payload.predicate.model);
  }
  if (payload.model) return normalizeModelIdentity(payload.model);
  if (payload.model_family || payload.model_vendor) {
    return normalizeModelIdentity({
      family: payload.model_family,
      vendor: payload.model_vendor,
      name: payload.model_name,
    });
  }
  return null;
}

export function isSupportedReceiptSchema(schemaVersion) {
  return (
    schemaVersion === RECEIPT_SCHEMA_V1 || schemaVersion === RECEIPT_SCHEMA_V2
  );
}

export function receiptDigest(envelope) {
  if (!envelope || !envelope.payload) return null;
  return sha256Hex(canonicalJson(envelope.payload));
}

export function buildSubject(headSha, treeSha256) {
  return [
    {
      name: `git:${headSha}`,
      digest: {
        sha256: treeSha256,
        gitCommit: headSha,
      },
    },
  ];
}

export function attachDsseView(envelope) {
  const payloadBytes = Buffer.from(canonicalJson(envelope.payload), "utf8");
  envelope.payloadType = DSSE_PAYLOAD_TYPE;
  envelope.payload_b64 = payloadBytes.toString("base64");
  envelope.signatures = [
    {
      keyid: envelope.signature.key_thumbprint,
      sig: envelope.signature.signature_b64,
    },
  ];
  return envelope;
}

export function checkEnvelopeSignature(entry, qorhubBin) {
  const env = entry && entry.envelope;
  if (!env || !env.payload || !env.signature) {
    return { ok: false, reason: "FAIL_INVALID_SIGNATURE", thumbprint: null };
  }
  const { public_key_b64, key_thumbprint, signature_b64, algorithm } =
    env.signature;
  if (algorithm !== "ml-dsa-65" || !public_key_b64 || !signature_b64) {
    return { ok: false, reason: "FAIL_INVALID_SIGNATURE", thumbprint: null };
  }
  const recomputedThumbprint = computeKeyThumbprint(public_key_b64);
  const payloadSigner =
    env.payload.signer_thumbprint || env.payload.issuer_thumbprint;
  if (
    recomputedThumbprint !== key_thumbprint ||
    recomputedThumbprint !== payloadSigner
  ) {
    return {
      ok: false,
      reason: "FAIL_INVALID_SIGNATURE",
      thumbprint: recomputedThumbprint,
    };
  }
  const payloadBytes = Buffer.from(canonicalJson(env.payload), "utf8");
  const res = qorhubCheck(payloadBytes, public_key_b64, signature_b64, {
    qorhubBin,
  });
  return {
    ok: res.valid === true,
    reason: res.valid === true ? null : "FAIL_INVALID_SIGNATURE",
    thumbprint: recomputedThumbprint,
  };
}

export function signPayload(payload, seatKey, opts = {}) {
  const payloadBytes = Buffer.from(canonicalJson(payload), "utf8");
  const sig = qorhubSign(payloadBytes, seatKey.private_key_b64, {
    qorhubBin: opts.qorhubBin,
  });
  const envelope = {
    schema_version: ENVELOPE_SCHEMA_V1,
    payload,
    signature: {
      algorithm: sig.algorithm,
      public_key_b64: seatKey.public_key_b64,
      key_thumbprint: seatKey.key_thumbprint,
      signature_b64: sig.signature_b64,
    },
  };
  if (opts.handoverText !== undefined) {
    envelope.handover_text = opts.handoverText;
  }
  return attachDsseView(envelope);
}
