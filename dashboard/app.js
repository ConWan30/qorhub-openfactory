const CHAIN = [
  "intent",
  "planning",
  "builder",
  "reviewer",
  "independent_verifier",
  "policy_gate",
  "release",
];

const state = {
  bundle: null,
  selectedId: null,
  selectedNode: "builder",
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
    return `capability ${declared.capability_digest || "unknown"} · chain ${(declared.chain_digests || []).length}`;
  }
  return [
    `paths ${(scope.allowed_paths || []).join(", ") || "none"}`,
    `actions ${(scope.allowed_actions || []).join(", ") || "none"}`,
    `tools ${(scope.allowed_tools || []).join(", ") || "none"}`,
    `expires ${scope.expires_utc || "unknown"}`,
    `chain ${(declared.chain_digests || []).length}`,
  ].join(" · ");
}

function formatTaint(decision, predicate) {
  const record = predicate?.taint;
  if (record) {
    const sources = (record.sources || [])
      .map((source) => `${source.type}:${(source.digest_sha256 || "").slice(0, 12)}`)
      .join(", ");
    const inherited = (record.inherited_from || []).length;
    return record.consumed_untrusted_input || inherited
      ? `tainted · sources ${sources || "none"} · inherited ${inherited}`
      : "disclosed · no untrusted input";
  }
  if (decision.taint?.effective_tainted) {
    const sources = (decision.taint.sources || [])
      .map((source) => source.type || source)
      .join(", ");
    return `tainted${sources ? " · " + sources : ""}`;
  }
  if (decision.taint && decision.taint.effective_tainted === false) {
    return "untainted";
  }
  return "not recorded";
}

function intentDigest(decision, predicate) {
  return (
    predicate?.intent?.digest ||
    policyRow(decision, "intent_reverification")?.details?.intent_digest ||
    null
  );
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
  const duration = 780;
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
    ["Signed tasks", counts.signed, ""],
    ["Blocked", counts.blocked, ""],
    ["Verified", counts.verifiedPct, "%"],
  ];
  document.getElementById("overview").innerHTML = cards
    .map(
      ([label, value, suffix], index) =>
        `<article class="stat" style="--i:${index}"><div class="label">${label === "Verified" ? "Verified %" : label}</div><div class="value" data-target="${value}" data-suffix="${suffix}">${animate ? "0" + suffix : value + suffix}</div></article>`
    )
    .join("");
  if (!animate) return;
  document.querySelectorAll(".stat .value").forEach((el) => {
    animateCount(el, Number(el.dataset.target), el.dataset.suffix || "");
  });
}

function renderPipeline() {
  const root = document.getElementById("pipeline");
  root.innerHTML = (state.bundle.releases || [])
    .map((release, index) => {
      const status = pipelineStatus(release.decision || {});
      const active = release.id === state.selectedId ? " active" : "";
      const reason = (release.decision?.reason_codes || [])[0] || release.decision?.status || "no decision";
      return `<article class="release${active}" data-id="${release.id}" style="--i:${index}">
        <div class="row"><strong>${escapeHtml(release.title)}</strong><span class="status ${status}">${status}</span></div>
        <div class="muted mono">${escapeHtml(reason)}</div>
      </article>`;
    })
    .join("");
  root.querySelectorAll(".release").forEach((el) => {
    el.addEventListener("click", () => {
      state.selectedId = el.dataset.id;
      render(false);
    });
  });
}

function renderTimeline() {
  const events = [];
  for (const release of state.bundle.releases || []) {
    const decision = release.decision || {};
    for (const role of ["builder", "reviewer", "independent_reviewer", "verifier"]) {
      const receipt = receiptFor(release, role === "independent_reviewer" ? "independent_reviewer" : role);
      const summary = decision[role] || decision[role === "verifier" ? "verifier" : role];
      if (!summary && !receipt) continue;
      events.push({
        when: receipt?.envelope?.payload?.timestamp_utc || decision.head_sha,
        text: `${release.title}: ${role} ${summary?.seat || receipt?.envelope?.payload?.seat || "unknown"}`,
      });
    }
    events.push({
      when: decision.head_sha,
      text: `${release.title}: gate ${pipelineStatus(decision)}`,
    });
  }
  document.getElementById("timeline").innerHTML = events
    .map(
      (event, index) =>
        `<li style="--i:${index}"><div class="when">${escapeHtml(event.when || "unspecified")}</div><div>${escapeHtml(event.text)}</div></li>`
    )
    .join("");
}

function renderChain() {
  const release = selectedRelease();
  const root = document.getElementById("chain");
  root.innerHTML = `<span class="flow" aria-hidden="true"></span>` + CHAIN.map((node, index) => {
    const active = node === state.selectedNode ? " active" : "";
    const arrow = index < CHAIN.length - 1 ? `<span class="arrow">→</span>` : "";
    return `<button class="node${active}" data-node="${node}" type="button" style="--i:${index}">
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
      ? "reported by gate output"
      : "missing";

  const rows = [
    field("Release", release.title),
    field("Node", node),
    field("Identity / seat", summary?.seat || payload.seat),
    field("Model family", summary?.model?.family || predicate.model?.family),
    field("Model vendor", summary?.model?.vendor || predicate.model?.vendor),
    field("Signature status", signature),
    field("Key thumbprint", summary?.key_thumbprint || payload.signer_thumbprint),
    field("Artifact hash", summary?.tree_sha256 || payload.tree_sha256 || decision.tree_sha256),
    field("HEAD", summary?.head_sha || payload.head_sha || decision.head_sha),
    field("Timestamp", payload.timestamp_utc),
    field("Delegation scope", formatDelegation(release, predicate)),
    field("Taint status", formatTaint(decision, predicate)),
    field("Intent digest", intentDigest(decision, predicate)),
    field("Reason codes", (decision.reason_codes || []).join(", ") || "none"),
    field("Pipeline status", status),
  ];

  const policies = (decision.policies || [])
    .map(
      (policy) =>
        `<div class="policy-row ${escapeHtml(policy.result)}"><span class="mono">${escapeHtml(policy.id)}</span> ${escapeHtml(policy.result)} · ${escapeHtml(policy.reason || "")}</div>`
    )
    .join("");

  const missing =
    status === "BLOCKED" || status === "DRIFT"
      ? `<p class="status ${status}">Missing proof: ${escapeHtml((decision.missing_proof || []).join(", ") || "see reason codes")}</p>
         <p class="status ${status}">Failure: ${escapeHtml((decision.reason_codes || []).join(", ") || "see policy rows")}</p>`
      : "";

  const inspector = document.getElementById("inspector");
  inspector.innerHTML = `
    <h3>Evidence inspector</h3>
    ${missing}
    <dl class="kv">${rows.join("")}</dl>
    <details open>
      <summary>Policy evaluation</summary>
      ${policies || "<p class='muted'>No policy rows in this decision.</p>"}
    </details>
    <details>
      <summary>Raw gate decision</summary>
      <pre>${escapeHtml(JSON.stringify(decision, null, 2))}</pre>
    </details>
  `;
  inspector.style.animation = "none";
  void inspector.offsetWidth;
  inspector.style.animation = "";
}

function render(animateIntro) {
  if (!state.selectedId && state.bundle.releases[0]) {
    state.selectedId = state.bundle.releases[0].id;
  }
  if (animateIntro) document.body.classList.remove("settled");
  else document.body.classList.add("settled");
  renderOverview(animateIntro);
  renderPipeline();
  renderTimeline();
  renderChain();
  renderInspector();
  if (animateIntro) {
    window.setTimeout(() => document.body.classList.add("settled"), 1400);
  }
}

function loadBundle(raw, sourceLabel) {
  state.bundle = normalizeBundle(raw);
  state.selectedId = state.bundle.releases[0]?.id || null;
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

if (window.QORHUB_FACTORY_DATA) {
  loadBundle(window.QORHUB_FACTORY_DATA, "sample: dashboard/data/factory.json");
} else {
  document.getElementById("inspector").textContent =
    "No sample data loaded. Use Load gate JSON to open a gate-decision/v1 file.";
}
