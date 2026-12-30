const passportState = {
  bundle: null,
  selectedSeat: null,
  selectedStampId: null,
  showEvidence: false,
  view: "releases",
};

function passportEscape(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function shortHash(value) {
  if (!value) return "—";
  if (value.startsWith("qorkey:sha256:") && value.length > 28) {
    return `${value.slice(0, 22)}…${value.slice(-6)}`;
  }
  return value.length > 24 ? `${value.slice(0, 14)}…${value.slice(-6)}` : value;
}

function hashButton(value) {
  if (!value) return `<span class="muted">not recorded</span>`;
  return `<button class="hash" type="button" data-full="${passportEscape(value)}" title="Click to copy">${passportEscape(shortHash(value))}</button>`;
}

function bindHashButtons(root) {
  root.querySelectorAll(".hash").forEach((el) => {
    el.addEventListener("click", async () => {
      const full = el.dataset.full;
      const expanded = el.dataset.expanded === "1";
      if (expanded) {
        el.dataset.expanded = "0";
        el.textContent = shortHash(full);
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
}

function normalizePassportBundle(raw) {
  if (raw && raw.schema_version === "qorhub-factory/passport-bundle/v0" && raw.passports) {
    return raw;
  }
  if (raw && raw.payload?.schema_version === "qorhub-openfactory/passport/v0") {
    const seat = raw.payload.predicate?.agent_seat || "loaded-agent";
    return {
      schema_version: "qorhub-factory/passport-bundle/v0",
      generated_from: "single passport envelope",
      passports: { [seat]: raw },
      stamps: [],
      reputation: {},
    };
  }
  throw new Error("Expected a passport-bundle/v0 document or a passport/v0 envelope");
}

function passportEntries() {
  return Object.entries(passportState.bundle?.passports || {}).map(([seat, envelope]) => ({
    seat,
    envelope,
    predicate: envelope?.payload?.predicate || {},
  }));
}

function selectedPassport() {
  const entries = passportEntries();
  return entries.find((entry) => entry.seat === passportState.selectedSeat) || entries[0] || null;
}

function passportStatus(predicate, envelope) {
  if (predicate.revoked === true || envelope?.revoked === true) return "REVOKED";
  const now = Date.now();
  const expires = Date.parse(predicate.expires_at);
  const issued = Date.parse(predicate.issued_at);
  if (Number.isFinite(expires) && now > expires) return "EXPIRED";
  if (Number.isFinite(issued) && now < issued) return "EXPIRED";
  return "VALID";
}

function stampsFor(seat) {
  const fromBundle = (passportState.bundle?.stamps || []).filter(
    (stamp) => stamp?.payload?.predicate?.agent_seat === seat
  );
  if (fromBundle.length) return fromBundle;
  const book = passportState.bundle?.stamp_book;
  const bookSeat = book?.stamps?.[0]?.payload?.predicate?.agent_seat;
  if (bookSeat === seat) return book.stamps || [];
  return [];
}

function reputationFor(seat) {
  return passportState.bundle?.reputation?.[seat] || null;
}

function formatStampTime(value) {
  if (!value) return "—";
  return value.replace("T", " ").replace(/\.\d+Z$/, "Z");
}

function ioidLabel(ioid) {
  if (!ioid) return "Unlinked / Reserved";
  const bits = [
    ioid.identifier,
    ioid.chain_id,
    ioid.nft_contract,
    ioid.token_id,
    ioid.machine_bound_account,
  ].filter(Boolean);
  return bits.join(" · ") || "Linked";
}

function setView(view) {
  passportState.view = view;
  document.getElementById("view-releases").hidden = view !== "releases";
  document.getElementById("view-passports").hidden = view !== "passports";
  document.getElementById("tab-releases").classList.toggle("active", view === "releases");
  document.getElementById("tab-passports").classList.toggle("active", view === "passports");
  document.getElementById("tab-releases").setAttribute("aria-selected", view === "releases" ? "true" : "false");
  document.getElementById("tab-passports").setAttribute("aria-selected", view === "passports" ? "true" : "false");
  document.getElementById("page-title").textContent =
    view === "passports" ? "Agent passports" : "Operations console";
  if (view === "passports") renderPassports();
  const nextHash = view === "passports" ? "#passports" : "#releases";
  if (location.hash !== nextHash) history.replaceState(null, "", nextHash);
}

function renderAgents() {
  const root = document.getElementById("agent-list");
  root.innerHTML = passportEntries()
    .map((entry) => {
      const status = passportStatus(entry.predicate, entry.envelope);
      const model = [entry.predicate.model?.family, entry.predicate.model?.vendor]
        .filter(Boolean)
        .join(" / ");
      const active = entry.seat === selectedPassport()?.seat ? " active" : "";
      return `<button class="agent${active}" type="button" data-seat="${passportEscape(entry.seat)}">
        <span>
          <span class="title">${passportEscape(entry.seat)}</span>
          <span class="model-badge">${passportEscape(model || "model unrecorded")}</span>
        </span>
        <span class="status ${status}">${status}</span>
      </button>`;
    })
    .join("");
  root.querySelectorAll(".agent").forEach((el) => {
    el.addEventListener("click", () => {
      passportState.selectedSeat = el.dataset.seat;
      passportState.selectedStampId = null;
      passportState.showEvidence = false;
      renderPassports();
    });
  });
}

function renderPassportCard() {
  const entry = selectedPassport();
  const root = document.getElementById("passport-card");
  if (!entry) {
    root.innerHTML = `<p class="muted">No passport loaded.</p>`;
    return;
  }
  const predicate = entry.predicate;
  const status = passportStatus(predicate, entry.envelope);
  const family = predicate.model?.family || "unrecorded";
  const vendor = predicate.model?.vendor || "unrecorded";
  root.innerHTML = `
    <article class="credential">
      <div class="credential-top">
        <div>
          <p class="credential-kicker">Agent passport v0</p>
          <h3>${passportEscape(entry.seat)}</h3>
          <p class="model-line">${passportEscape(family)} · ${passportEscape(vendor)}</p>
        </div>
        <span class="status ${status}">${status}</span>
      </div>
      <dl class="kv passport-kv">
        <dt>Agent key</dt><dd>${hashButton(predicate.agent_thumbprint)}</dd>
        <dt>Principal</dt><dd>${passportEscape(predicate.principal_seat || "—")}</dd>
        <dt>Owner key</dt><dd>${hashButton(predicate.principal_thumbprint)}</dd>
        <dt>Issued</dt><dd>${passportEscape(predicate.issued_at || "—")}</dd>
        <dt>Expires</dt><dd>${passportEscape(predicate.expires_at || "—")}</dd>
        <dt>Root grant</dt><dd>${hashButton(predicate.root_capability_digest)}</dd>
        <dt>ioID</dt><dd class="${predicate.ioid ? "" : "reserved"}">${passportEscape(ioidLabel(predicate.ioid))}</dd>
      </dl>
      <p class="muted credential-note">Displayed fields come from the signed envelope. This viewer does not verify signatures.</p>
    </article>
  `;
  bindHashButtons(root);
}

function metric(label, value, tone) {
  return `<div class="rep-metric"><div class="label">${passportEscape(label)}</div><div class="value${tone ? " " + tone : ""}">${passportEscape(value)}</div></div>`;
}

function renderReputation() {
  const entry = selectedPassport();
  const root = document.getElementById("reputation");
  const summary = entry ? reputationFor(entry.seat) : null;
  if (!summary) {
    root.innerHTML = `<p class="muted">No reputation summary in this bundle.</p>`;
    return;
  }
  const rate = summary.independent_reverification || {};
  const rateText = rate.total > 0 ? `${rate.passed}/${rate.total}` : "none recorded";
  const evidence = summary.evidence || {};
  const digestRows = [
    ["Passport", evidence.passport_digest],
    ...(evidence.stamp_digests || []).map((digest, index) => [`Stamp ${index + 1}`, digest]),
    ...(evidence.receipt_digests || []).map((digest, index) => [`Receipt ${index + 1}`, digest]),
    ...(evidence.gate_decision_digests || []).map((digest, index) => [`Decision ${index + 1}`, digest]),
  ];
  root.innerHTML = `
    <div class="rep-grid">
      ${metric("Verified", summary.verified_releases ?? 0, "ok")}
      ${metric("Blocked", summary.blocked ?? 0, summary.blocked ? "bad" : "")}
      ${metric("Drift", summary.drift ?? 0, summary.drift ? "warn" : "")}
      ${metric("Re-verify", rateText)}
      ${metric("Taint", summary.taint_exposure_count ?? 0, summary.taint_exposure_count ? "warn" : "")}
    </div>
    <p class="muted">Recomputed from signed receipts, stamps, and gate decisions. Not a self-asserted score.</p>
    <button id="toggle-evidence" type="button">${passportState.showEvidence ? "Hide evidence digests" : "Show evidence digests"}</button>
    <dl class="kv evidence-list"${passportState.showEvidence ? "" : " hidden"}>
      ${digestRows
        .map(([label, digest]) => `<dt>${passportEscape(label)}</dt><dd>${hashButton(digest)}</dd>`)
        .join("")}
    </dl>
  `;
  root.querySelector("#toggle-evidence").addEventListener("click", () => {
    passportState.showEvidence = !passportState.showEvidence;
    renderReputation();
  });
  bindHashButtons(root);
}

function renderStampBook() {
  const entry = selectedPassport();
  const stamps = entry ? stampsFor(entry.seat) : [];
  const root = document.getElementById("stamp-book");
  const stage = document.getElementById("stamp-stage");
  stage.classList.toggle("inspecting", Boolean(passportState.selectedStampId));
  if (!stamps.length) {
    root.innerHTML = `<p class="muted">No stamps for this agent.</p>`;
  } else {
    root.innerHTML = stamps
      .map((stamp) => {
        const predicate = stamp.payload?.predicate || {};
        const stampId = stamp.payload?.stamp_id;
        const active = stampId === passportState.selectedStampId ? " active" : "";
        const kind = predicate.evidence_kind === "receipt" ? "receipt" : "gate decision";
        return `<button class="stamp${active}" type="button" data-stamp="${passportEscape(stampId)}">
          <span class="status ${passportEscape(predicate.verdict || "")}">${passportEscape(predicate.verdict || "UNKNOWN")}</span>
          <span class="stamp-verifier">${passportEscape(predicate.verifier_seat || "verifier")}</span>
          <span class="stamp-ref">${passportEscape(kind)}</span>
          <span class="stamp-time">${passportEscape(formatStampTime(predicate.issued_at))}</span>
          <span class="stamp-digest mono">${passportEscape(shortHash(predicate.evidence_digest))}</span>
        </button>`;
      })
      .join("");
    root.querySelectorAll(".stamp").forEach((el) => {
      el.addEventListener("click", () => {
        passportState.selectedStampId =
          passportState.selectedStampId === el.dataset.stamp ? null : el.dataset.stamp;
        renderStampBook();
      });
    });
  }
  renderStampInspector();
}

function renderStampInspector() {
  const panel = document.getElementById("stamp-inspector");
  const entry = selectedPassport();
  const stamp = stampsFor(entry?.seat).find(
    (item) => item.payload?.stamp_id === passportState.selectedStampId
  );
  if (!stamp) {
    panel.hidden = true;
    panel.innerHTML = "";
    return;
  }
  const predicate = stamp.payload?.predicate || {};
  panel.hidden = false;
  panel.innerHTML = `
    <div class="panel-head">
      <h2>Stamp JSON</h2>
      <span class="hint">${passportEscape(predicate.verifier_seat || "")} · ${passportEscape(predicate.verdict || "")}</span>
    </div>
    <pre>${passportEscape(JSON.stringify(stamp, null, 2))}</pre>
  `;
}

function renderPassports() {
  if (!passportState.bundle) return;
  if (!passportState.selectedSeat) {
    passportState.selectedSeat = passportEntries()[0]?.seat || null;
  }
  renderAgents();
  renderPassportCard();
  renderReputation();
  renderStampBook();
}

function loadPassportBundle(raw, sourceLabel) {
  passportState.bundle = normalizePassportBundle(raw);
  passportState.selectedSeat = passportEntries()[0]?.seat || null;
  passportState.selectedStampId = null;
  passportState.showEvidence = false;
  document.getElementById("passport-source-label").textContent = sourceLabel;
  renderPassports();
}

document.getElementById("tab-releases").addEventListener("click", () => setView("releases"));
document.getElementById("tab-passports").addEventListener("click", () => setView("passports"));

document.getElementById("passport-file-input").addEventListener("change", async (event) => {
  const file = event.target.files && event.target.files[0];
  if (!file) return;
  try {
    const raw = JSON.parse(await file.text());
    loadPassportBundle(raw, file.name);
  } catch (error) {
    document.getElementById("passport-source-label").textContent = error.message;
  }
});

document.getElementById("reset-passport-sample").addEventListener("click", () => {
  loadPassportBundle(window.QORHUB_PASSPORT_DATA, "sample: dashboard/data/passport.json");
});

if (window.QORHUB_PASSPORT_DATA) {
  loadPassportBundle(window.QORHUB_PASSPORT_DATA, "sample: dashboard/data/passport.json");
}

if (location.hash === "#passports") setView("passports");
