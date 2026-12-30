const CHAIN = [
  "intent",
  "planning",
  "builder",
  "reviewer",
  "independent_verifier",
  "policy_gate",
  "release",
];

const GROUPS = [
  ["Core", ["release-missing-review", "release-verified", "release-drift", "release-same-signer"]],
  ["Model diversity", ["release-model-diverse", "release-same-model"]],
  ["Untrusted input", ["release-taint-reviewed", "release-taint-missing-review"]],
  ["Delegation", ["release-delegation-attenuated", "release-delegation-widened"]],
  ["Request proof", ["release-intent-matched", "release-intent-claimed-fail", "release-all-four"]],
];

const SHORT_TITLES = {
  "release-missing-review": "No reviewer",
  "release-verified": "Distinct review",
  "release-drift": "Tree drift",
  "release-same-signer": "Same signer",
  "release-model-diverse": "Diverse review",
  "release-same-model": "Same model",
  "release-taint-reviewed": "Taint reviewed",
  "release-taint-missing-review": "Taint unchecked",
  "release-delegation-attenuated": "Attenuated chain",
  "release-delegation-widened": "Widened chain",
  "release-intent-matched": "Intent matched",
  "release-intent-claimed-fail": "Claimed check failed",
  "release-all-four": "All four policies",
};

const REASON_TEXT = {
  FAIL_MISSING_REVIEWER_RECEIPT: "No reviewer receipt is present, so this release cannot ship.",
  FAIL_TREE_DRIFT_AFTER_BUILD: "The tree changed after the builder signed.",
  FAIL_TREE_DRIFT_AFTER_REVIEW: "The tree changed after the reviewer signed.",
  FAIL_SELF_APPROVAL_SAME_SIGNER: "Builder and reviewer used the same signing key.",
  FAIL_SAME_MODEL_FAMILY: "The reviewer used the same model family as the builder.",
  FAIL_SAME_MODEL_VENDOR: "The reviewer used the same model vendor as the builder.",
  FAIL_TAINTED_WORK_REQUIRES_EXTRA_REVIEW: "Tainted work is missing the required extra review.",
  FAIL_DELEGATION_WIDENED: "A capability in the chain was widened beyond its parent.",
  FAIL_ACCEPTANCE_CHECK_FAILED: "The recorded acceptance check failed when the gate re-ran it.",
  FAIL_VERIFIER_CLAIM_MISMATCH: "The verifier claimed a result that does not match the re-run check.",
};

const state = {
  bundle: null,
  selectedId: null,
  selectedNode: "builder",
  filter: "ALL",
  showAllEvents: false,
  showAllPolicies: false,
};

function pipelineStatus(decision) {
  const codes = decision.reason_codes || [];
  if (decision.decision === "PASS") return "VERIFIED";
  if (decision.decision === "SKIPPED") return "PENDING";
  if (codes.some((code) => String(code).includes("TREE_DRIFT"))) return "DRIFT";
  return "BLOCKED";
}

function normalizeBundle(raw) {
  if (raw && Array.isArray(raw.releases)) return raw;
  if (raw && raw.schema_version === "qorhub-openfactory/gate-decision/v1") {
    return {
      schema_version: "qorhub-factory/dashboard-bundle/v1",
      generated_from: "single gate-decision/v1 document",
      releases: [{ id: "loaded-decision", title: "Loaded gate decision", decision: raw, receipts: [] }],
    };
  }
  throw new Error("Expected a dashboard bundle or a gate-decision/v1 document");
}

function selectedRelease() {
  return (state.bundle.releases || []).find((item) => item.id === state.selectedId) || state.bundle.releases[0];
}

function receiptFor(release, role) {
  return (release.receipts || []).find((item) => item.envelope?.payload?.role === role) || null;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function shortTitle(release) {
  return SHORT_TITLES[release.id] || release.title;
}

function policyRow(decision, id) {
  return (decision.policies || []).find((policy) => policy.id === id) || null;
}

function capabilityFor(release, digest) {
  if (!digest) return null;
  return (release.capabilities || []).find((item) => item.digest === digest) || null;
}

function formatDelegation(release, predicate) {
  const declared = predicate?.delegation;
  if (!declared) return "not recorded";
  const leaf = capabilityFor(release, declared.capability_digest);
  const scope = leaf?.envelope?.payload;
  if (!scope) {
    return `chain ${(declared.chain_digests || []).length}`;
  }
  return [
    (scope.allowed_paths || []).join(", ") || "no paths",
    (scope.allowed_actions || []).join(", ") || "no actions",
    `chain ${(declared.chain_digests || []).length}`,
  ].join(" · ");
}

function formatTaint(decision, predicate) {
  const record = predicate?.taint;
  if (record) {
    const sources = (record.sources || []).map((source) => source.type).join(", ");
    const inherited = (record.inherited_from || []).length;
    return record.consumed_untrusted_input || inherited
      ? `tainted · ${sources || "inherited"}`
      : "disclosed · clean";
  }
  if (decision.taint?.effective_tainted) return "tainted";
  if (decision.taint && decision.taint.effective_tainted === false) return "untainted";
  return "not recorded";
}

function intentDigest(decision, predicate) {
  return (
    predicate?.intent?.digest ||
    policyRow(decision, "intent_reverification")?.details?.intent_digest ||
    null
  );
}

function verdictSentence(decision) {
  const status = pipelineStatus(decision);
  if (status === "VERIFIED") return "Every required policy matched the current tree.";
  const codes = decision.reason_codes || [];
  const mapped = codes.map((code) => REASON_TEXT[code]).find(Boolean);
  if (mapped) return mapped;
  if (codes.length) return `The gate blocked this release: ${codes[0]}.`;
  return "The gate did not mark this release ready.";
}

function overviewCounts(releases) {
  const agents = new Set();
  let signed = 0;
  let blocked = 0;
  let verified = 0;
  for (const release of releases) {
    const decision = release.decision || {};
    for (const role of ["builder", "reviewer", "approver", "independent_reviewer", "verifier"]) {
      if (decision[role]?.seat) agents.add(decision[role].seat);
    }
    signed += (release.receipts || []).length;
    const status = pipelineStatus(decision);
    if (status === "VERIFIED") verified += 1;
    if (status === "BLOCKED") blocked += 1;
  }
  const total = releases.length || 1;
  return {
    agents: agents.size,
    signed,
    blocked,
    verifiedPct: Math.round((verified / total) * 100),
  };
}

function nodeModel(release, node) {
  const decision = release.decision || {};
  if (node === "builder") return decision.builder;
  if (node === "reviewer") return decision.reviewer;
  if (node === "independent_verifier") return decision.verifier || decision.independent_reviewer;
  if (node === "policy_gate" || node === "release") {
    return {
      seat: "qorhub-gate",
      verdict: decision.verdict,
      head_sha: decision.head_sha,
      tree_sha256: decision.tree_sha256,
    };
  }
  return null;
}

function nodeState(release, node) {
  const decision = release.decision || {};
  const status = pipelineStatus(decision);
  if (node === "intent") {
    const policy = (decision.policies || []).find((p) => p.id === "intent_reverification");
    return policy ? policy.result.toUpperCase() : "NOT REQUIRED";
  }
  if (node === "planning") {
    const policy = (decision.policies || []).find((p) => p.id === "delegation_valid");
    return policy ? policy.result.toUpperCase() : "NOT REQUIRED";
  }
  if (node === "builder") {
    if (!decision.builder) return "MISSING";
    return status === "DRIFT" ? "DRIFT" : decision.checks?.builder_receipt_valid ? "SIGNED" : "INVALID";
  }
  if (node === "reviewer") {
    if (!decision.reviewer) return "MISSING";
    return status === "DRIFT" ? "DRIFT" : decision.checks?.reviewer_receipt_valid ? "SIGNED" : "INVALID";
  }
  if (node === "independent_verifier") {
    if (decision.verifier || decision.independent_reviewer) {
      if (decision.verifier && decision.checks?.intent_reverification === false) return "CLAIMED";
      return "SIGNED";
    }
    const missing = decision.missing_proof || [];
    if (missing.includes("independent_reviewer_receipt") || missing.includes("verifier_receipt")) {
      return "MISSING";
    }
    return "NOT REQUIRED";
  }
  if (node === "policy_gate") return status === "DRIFT" ? "DRIFT" : decision.decision || "UNKNOWN";
  if (node === "release") return status === "VERIFIED" ? "RELEASED" : "HELD";
  return "UNKNOWN";
}

function prefersReducedMotion() {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function animateCount(el, target, suffix) {
  if (prefersReducedMotion()) {
    el.textContent = target + suffix;
    return;
  }
  const start = performance.now();
  const duration = 640;
  function frame(now) {
    const t = Math.min(1, (now - start) / duration);
    const eased = 1 - Math.pow(1 - t, 3);
    el.textContent = Math.round(target * eased) + suffix;
    if (t < 1) requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}

function renderOverview(animate) {
  const counts = overviewCounts(state.bundle.releases || []);
  const cards = [
    ["Agents", counts.agents, ""],
    ["Signed", counts.signed, ""],
    ["Blocked", counts.blocked, ""],
    ["Verified", counts.verifiedPct, "%"],
  ];
  document.getElementById("overview").innerHTML = cards
    .map(
      ([label, value, suffix]) =>
        `<article class="stat"><div class="label">${label === "Verified" ? "Verified %" : label}</div><div class="value" data-target="${value}" data-suffix="${suffix}">${animate ? "0" + suffix : value + suffix}</div></article>`
    )
    .join("");
  if (!animate) return;
  document.querySelectorAll(".stat .value").forEach((el) => {
    animateCount(el, Number(el.dataset.target), el.dataset.suffix || "");
  });
}

function renderFilters() {
  const root = document.getElementById("filters");
  root.innerHTML = ["ALL", "BLOCKED", "VERIFIED", "DRIFT"]
    .map((name) => {
      const active = state.filter === name ? " active" : "";
      const label = name === "ALL" ? "All" : name[0] + name.slice(1).toLowerCase();
      return `<button class="chip${active}" type="button" data-filter="${name}">${label}</button>`;
    })
    .join("");
  root.querySelectorAll(".chip").forEach((el) => {
    el.addEventListener("click", () => {
      state.filter = el.dataset.filter;
      render(false);
    });
  });
}

function visibleReleases() {
  return (state.bundle.releases || []).filter((release) => {
    if (state.filter === "ALL") return true;
    return pipelineStatus(release.decision || {}) === state.filter;
  });
}

function renderPipeline() {
  const visible = visibleReleases();
  const grouped = GROUPS.map(([label, ids]) => [
    label,
    visible.filter((release) => ids.includes(release.id)),
  ]).filter(([, items]) => items.length);
  const known = new Set(GROUPS.flatMap(([, ids]) => ids));
  const other = visible.filter((release) => !known.has(release.id));
  if (other.length) grouped.push(["Other", other]);

  const root = document.getElementById("pipeline");
  root.innerHTML = grouped
    .map(([label, items]) => {
      const rows = items
        .map((release) => {
          const status = pipelineStatus(release.decision || {});
          const active = release.id === state.selectedId ? " active" : "";
          return `<button class="release${active}" data-id="${escapeHtml(release.id)}" type="button">
            <span class="title">${escapeHtml(shortTitle(release))}</span>
            <span class="status ${status}">${status}</span>
          </button>`;
        })
        .join("");
      return `<div class="group-label">${escapeHtml(label)}</div>${rows}`;
    })
    .join("");
  root.querySelectorAll(".release").forEach((el) => {
    el.addEventListener("click", () => {
      state.selectedId = el.dataset.id;
      state.showAllPolicies = false;
      render(false);
    });
  });
  root.querySelector(".release.active")?.scrollIntoView({ block: "nearest" });
}

function eventsFor(release) {
  const events = [];
  const decision = release.decision || {};
  for (const role of ["builder", "reviewer", "independent_reviewer", "verifier"]) {
    const receipt = receiptFor(release, role);
    const summary = decision[role];
    if (!summary && !receipt) continue;
    const stamp = receipt?.envelope?.payload?.timestamp_utc || "";
    events.push({
      when: stamp ? stamp.slice(11, 19) : "—",
      text: `${role.replaceAll("_", " ")} · ${summary?.seat || receipt?.envelope?.payload?.seat || "unknown"}`,
    });
  }
  events.push({
    when: "gate",
    text: `${shortTitle(release)} · ${pipelineStatus(decision)}`,
  });
  return events;
}

function renderTimeline() {
  const releases = state.showAllEvents ? state.bundle.releases || [] : [selectedRelease()];
  const events = releases.flatMap((release) => eventsFor(release));
  document.getElementById("timeline").innerHTML = events
    .map((event) => `<li><div class="when">${escapeHtml(event.when)}</div><div>${escapeHtml(event.text)}</div></li>`)
    .join("");
  document.getElementById("toggle-events").textContent = state.showAllEvents ? "Selected only" : "Show all";
}

function renderChain() {
  const release = selectedRelease();
  const root = document.getElementById("chain");
  root.innerHTML =
    `<span class="flow" aria-hidden="true"></span>` +
    CHAIN.map((node, index) => {
      const active = node === state.selectedNode ? " active" : "";
      const arrow = index < CHAIN.length - 1 ? `<span class="arrow">→</span>` : "";
      return `<button class="node${active}" data-node="${node}" type="button">
        <div class="role">${node.replaceAll("_", " ")}</div>
        <div class="state">${nodeState(release, node)}</div>
      </button>${arrow}`;
    }).join("");
  root.querySelectorAll(".node").forEach((el) => {
    el.addEventListener("click", () => {
      state.selectedNode = el.dataset.node;
      render(false);
    });
  });
}

function field(label, value) {
  const text = value == null || value === "" ? "not recorded" : value;
  return `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(text)}</dd>`;
}

function hashField(label, value) {
  if (!value) return field(label, null);
  const short = value.length > 24 ? `${value.slice(0, 14)}…${value.slice(-6)}` : value;
  return `<dt>${escapeHtml(label)}</dt><dd><button class="hash" type="button" data-full="${escapeHtml(value)}" title="Click to copy">${escapeHtml(short)}</button></dd>`;
}

function policyHtml(policy) {
  return `<div class="policy-row ${escapeHtml(policy.result)}">${escapeHtml(policy.id)} · ${escapeHtml(policy.result)}</div>`;
}

function renderInspector() {
  const release = selectedRelease();
  const decision = release.decision || {};
  const node = state.selectedNode;
  const summary = nodeModel(release, node);
  const receipt =
    node === "independent_verifier"
      ? receiptFor(release, "verifier") || receiptFor(release, "independent_reviewer")
      : receiptFor(release, node);
  const payload = receipt?.envelope?.payload || {};
  const predicate = payload.predicate || {};
  const status = pipelineStatus(decision);
  const signature = receipt
    ? receipt.envelope?.signature?.algorithm || "present"
    : summary
      ? "reported by gate"
      : "missing";

  const policies = decision.policies || [];
  const failing = policies.filter((policy) => policy.result === "fail");
  const primary = state.showAllPolicies ? policies : failing;

  const rows = [
    field("Release", release.title),
    field("Node", `${node} · ${summary?.seat || payload.seat || "—"}`),
    field("Model", [summary?.model?.family || predicate.model?.family, summary?.model?.vendor || predicate.model?.vendor].filter(Boolean).join(" / ") || null),
    field("Signature", signature),
    hashField("Key", summary?.key_thumbprint || payload.signer_thumbprint),
    hashField("Tree", summary?.tree_sha256 || payload.tree_sha256 || decision.tree_sha256),
    field("Delegation", formatDelegation(release, predicate)),
    field("Taint", formatTaint(decision, predicate)),
    hashField("Intent", intentDigest(decision, predicate)),
  ];

  const missing =
    status === "BLOCKED" || status === "DRIFT"
      ? `<p class="muted">Missing proof: ${escapeHtml((decision.missing_proof || []).join(", ") || "see failing policies")}</p>`
      : "";

  const inspector = document.getElementById("inspector");
  inspector.innerHTML = `
    <div class="verdict">
      <span class="status ${status}">${status}</span>
      <p>${escapeHtml(verdictSentence(decision))}</p>
      ${missing}
    </div>
    <dl class="kv">${rows.join("")}</dl>
    <div class="policies">${
      primary.map(policyHtml).join("") ||
      (status === "VERIFIED"
        ? "<p class='muted'>Required policies passed.</p>"
        : "<p class='muted'>No failing policy rows.</p>")
    }</div>
    <details>
      <summary>${state.showAllPolicies ? "Hide quiet policy rows" : "Show passing and skipped policies"}</summary>
    </details>
    <details>
      <summary>Raw gate decision</summary>
      <pre>${escapeHtml(JSON.stringify(decision, null, 2))}</pre>
    </details>
  `;
  inspector.querySelector("details summary").addEventListener("click", (event) => {
    event.preventDefault();
    state.showAllPolicies = !state.showAllPolicies;
    renderInspector();
  });
  inspector.querySelectorAll(".hash").forEach((el) => {
    el.addEventListener("click", async () => {
      const full = el.dataset.full;
      const expanded = el.dataset.expanded === "1";
      if (expanded) {
        el.dataset.expanded = "0";
        el.textContent = full.length > 24 ? `${full.slice(0, 14)}…${full.slice(-6)}` : full;
        return;
      }
      el.dataset.expanded = "1";
      el.textContent = full;
      try {
        await navigator.clipboard.writeText(full);
      } catch {
        // Clipboard can be unavailable; the expanded value is still readable.
      }
    });
  });
  inspector.style.animation = "none";
  void inspector.offsetWidth;
  inspector.style.animation = "inspector-in 0.2s both";
}

function render(animateIntro) {
  if (!state.selectedId && state.bundle.releases[0]) {
    state.selectedId = state.bundle.releases[0].id;
  }
  renderOverview(animateIntro);
  renderFilters();
  renderPipeline();
  renderTimeline();
  renderChain();
  renderInspector();
}

function loadBundle(raw, sourceLabel) {
  state.bundle = normalizeBundle(raw);
  state.selectedId = state.bundle.releases[0]?.id || null;
  state.filter = "ALL";
  state.showAllEvents = false;
  state.showAllPolicies = false;
  document.getElementById("source-label").textContent = sourceLabel;
  render(true);
}

document.getElementById("file-input").addEventListener("change", async (event) => {
  const file = event.target.files && event.target.files[0];
  if (!file) return;
  const raw = JSON.parse(await file.text());
  loadBundle(raw, file.name);
});

document.getElementById("reset-sample").addEventListener("click", () => {
  loadBundle(window.QORHUB_FACTORY_DATA, "sample: dashboard/data/factory.json");
});

document.getElementById("toggle-events").addEventListener("click", () => {
  state.showAllEvents = !state.showAllEvents;
  renderTimeline();
});

if (window.QORHUB_FACTORY_DATA) {
  loadBundle(window.QORHUB_FACTORY_DATA, "sample: dashboard/data/factory.json");
} else {
  document.getElementById("inspector").textContent =
    "No sample data loaded. Use Load gate JSON to open a gate-decision/v1 file.";
}
