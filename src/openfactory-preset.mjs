import fs from "node:fs";
import path from "node:path";
import { readFileFromGitRef, runGit } from "./git-snapshot.mjs";
import { POLICY_SCHEMA_V1, normalizeDiversityPolicy } from "./policy.mjs";
import { normalizeTaintPolicy } from "./taint.mjs";

export const OPENFACTORY_FACTORY_HOMES = ["factory", ".factory"];
export const OPENFACTORY_REQUIRED_ROLES = ["lead", "builder", "reviewer"];
export const OPENFACTORY_STANDARD_WORKFLOWS = ["bug", "feature", "review", "upkeep"];

export const ROLE_MAP = {
  lead: {
    factory_role: "lead",
    qorhub_roles: ["delegator", "principal"],
    purpose: "intent and delegation issuer",
  },
  builder: {
    factory_role: "builder",
    qorhub_roles: ["builder"],
    purpose: "builder seat",
  },
  reviewer: {
    factory_role: "reviewer",
    qorhub_roles: ["reviewer"],
    purpose: "independent reviewer seat",
  },
};

export const WORKFLOW_POLICY_DEFAULTS = {
  bug: {
    require_distinct_signers: true,
    require_test_integrity: true,
    notes:
      "A bug fix must keep a holding test. Test integrity stays on so the suite cannot be loosened.",
  },
  feature: {
    require_distinct_signers: true,
    require_test_integrity: true,
    notes:
      "A feature is reviewed once as a whole. Test integrity stays on so the suite cannot be loosened.",
  },
  review: {
    require_distinct_signers: true,
    require_test_integrity: false,
    notes:
      "Review reads an existing change. Test integrity stays on only when the base policy already requires it.",
  },
  upkeep: {
    require_distinct_signers: true,
    require_test_integrity: true,
    notes:
      "Upkeep must never skip, delete, or loosen a test. Test integrity stays on.",
  },
};

function fail(reasons, missing = [], extra = {}) {
  return {
    ok: false,
    reasons: Array.from(new Set(reasons)),
    missing: Array.from(new Set(missing)),
    ...extra,
  };
}

function parseFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(text || ""));
  if (!match) return null;
  const head = {};
  for (const line of match[1].split(/\r?\n/)) {
    const item = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!item) continue;
    head[item[1]] = item[2].trim().replace(/^["']|["']$/g, "");
  }
  return head;
}

function yes(value) {
  return /^(yes|true)$/i.test(String(value || ""));
}

function listWorktreeFiles(root) {
  const files = [];
  const walk = (dir, prefix) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.isFile()) files.push(rel);
    }
  };
  walk(root, "");
  return files.sort();
}

function listRefFiles(cwd, gitRef, factoryDir) {
  const raw = runGit(["ls-tree", "-r", "--name-only", gitRef, factoryDir], {
    cwd,
    allowFail: true,
  });
  if (raw === null) return null;
  const prefix = `${factoryDir.replace(/\/+$/, "")}/`;
  return raw
    .split("\n")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => (item.startsWith(prefix) ? item.slice(prefix.length) : item))
    .sort();
}

function readFactoryFile({ cwd, factoryDir, relPath, policyRef }) {
  if (policyRef) {
    return readFileFromGitRef(cwd, policyRef, `${factoryDir}/${relPath}`);
  }
  const full = path.join(cwd, factoryDir, relPath);
  if (!fs.existsSync(full)) return null;
  return fs.readFileSync(full, "utf8");
}

export function resolveFactoryDir(cwd, explicitDir) {
  if (explicitDir) return explicitDir.replace(/\/+$/, "") || "factory";
  for (const home of OPENFACTORY_FACTORY_HOMES) {
    if (fs.existsSync(path.join(cwd, home, "factory.json"))) return home;
  }
  return "factory";
}

export function readOpenFactoryLayout(opts = {}) {
  const cwd = opts.cwd || process.cwd();
  const factoryDir = resolveFactoryDir(cwd, opts.factoryDir);
  const source = opts.policyRef ? `${opts.policyRef}:${factoryDir}` : path.join(cwd, factoryDir);
  const files = opts.policyRef
    ? listRefFiles(cwd, opts.policyRef, factoryDir)
    : fs.existsSync(path.join(cwd, factoryDir))
      ? listWorktreeFiles(path.join(cwd, factoryDir))
      : null;

  if (!files) {
    return fail(["FAIL_FACTORY_PRESET_MISSING"], ["factory_dir"], {
      source,
      factory_dir: factoryDir,
    });
  }

  const rawJson = readFactoryFile({
    cwd,
    factoryDir,
    relPath: "factory.json",
    policyRef: opts.policyRef,
  });
  if (!rawJson) {
    return fail(["FAIL_FACTORY_PRESET_MISSING"], ["factory.json"], {
      source,
      factory_dir: factoryDir,
    });
  }

  let manifest;
  try {
    manifest = JSON.parse(rawJson);
  } catch {
    return fail(["FAIL_FACTORY_PRESET_INVALID"], ["factory.json"], {
      source,
      factory_dir: factoryDir,
      error: "factory.json is not valid JSON",
    });
  }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return fail(["FAIL_FACTORY_PRESET_INVALID"], ["factory.json"], {
      source,
      factory_dir: factoryDir,
      error: "factory.json must be an object",
    });
  }
  if (manifest.openfactory !== 1) {
    return fail(["FAIL_FACTORY_PRESET_INVALID"], ["factory.json.openfactory"], {
      source,
      factory_dir: factoryDir,
      error: "factory.json openfactory version must be 1",
    });
  }

  const roles = {};
  for (const file of files.filter((item) => /^roles\/[^/]+\.md$/.test(item))) {
    const id = path.basename(file, ".md");
    const text = readFactoryFile({
      cwd,
      factoryDir,
      relPath: file,
      policyRef: opts.policyRef,
    });
    const head = parseFrontmatter(text);
    if (!head || !head.name || !head.does) {
      return fail(["FAIL_FACTORY_PRESET_INVALID"], [file], {
        source,
        factory_dir: factoryDir,
        error: `${file} is missing required frontmatter`,
      });
    }
    roles[id] = {
      id,
      file,
      name: head.name,
      does: head.does,
      never: head.never || null,
      edits: yes(head.edits),
      reviews: yes(head.reviews),
      hands_to: String(head["hands-to"] || "")
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
      model: head.model || manifest.model || null,
    };
  }

  const workflows = {};
  for (const file of files.filter((item) => /^workflows\/[^/]+\.md$/.test(item))) {
    const id = path.basename(file, ".md");
    const text = readFactoryFile({
      cwd,
      factoryDir,
      relPath: file,
      policyRef: opts.policyRef,
    });
    const head = parseFrontmatter(text);
    if (!head || !head.name || !head.does || !head.starts || !head.done) {
      return fail(["FAIL_FACTORY_PRESET_INVALID"], [file], {
        source,
        factory_dir: factoryDir,
        error: `${file} is missing required frontmatter`,
      });
    }
    workflows[id] = {
      id,
      file,
      name: head.name,
      does: head.does,
      starts: head.starts,
      done: head.done,
    };
  }

  const missingRoles = OPENFACTORY_REQUIRED_ROLES.filter((role) => !roles[role]);
  if (missingRoles.length > 0) {
    return fail(["FAIL_FACTORY_PRESET_INVALID"], missingRoles.map((role) => `roles/${role}.md`), {
      source,
      factory_dir: factoryDir,
      error: `factory is missing required roles: ${missingRoles.join(", ")}`,
    });
  }
  if (roles.lead.reviews || roles.lead.edits) {
    return fail(["FAIL_FACTORY_PRESET_INVALID"], ["roles/lead.md"], {
      source,
      factory_dir: factoryDir,
      error: "lead must not edit or review",
    });
  }
  if (!roles.builder.edits) {
    return fail(["FAIL_FACTORY_PRESET_INVALID"], ["roles/builder.md"], {
      source,
      factory_dir: factoryDir,
      error: "builder must be allowed to edit",
    });
  }
  if (!roles.reviewer.reviews || roles.reviewer.edits) {
    return fail(["FAIL_FACTORY_PRESET_INVALID"], ["roles/reviewer.md"], {
      source,
      factory_dir: factoryDir,
      error: "reviewer must review and must not edit",
    });
  }
  const missingWorkflows = OPENFACTORY_STANDARD_WORKFLOWS.filter((name) => !workflows[name]);
  if (missingWorkflows.length > 0) {
    return fail(
      ["FAIL_FACTORY_PRESET_INVALID"],
      missingWorkflows.map((name) => `workflows/${name}.md`),
      {
        source,
        factory_dir: factoryDir,
        error: `factory is missing required workflows: ${missingWorkflows.join(", ")}`,
      }
    );
  }

  return {
    ok: true,
    reasons: [],
    missing: [],
    source,
    factory_dir: factoryDir,
    manifest: {
      openfactory: manifest.openfactory,
      name: manifest.name || null,
      title: manifest.title || null,
      model: manifest.model || null,
    },
    roles,
    workflows,
    extensions: files.filter((item) => /^extensions\/[^/]+\.md$/.test(item)),
    role_map: ROLE_MAP,
  };
}

export function resolveWorkflowPolicy(workflowId, layout) {
  if (!workflowId) {
    return fail(["FAIL_FACTORY_WORKFLOW_MISSING"], ["workflow"]);
  }
  if (!layout?.workflows?.[workflowId]) {
    return fail(["FAIL_FACTORY_WORKFLOW_UNKNOWN"], [`workflows/${workflowId}.md`]);
  }
  const defaults = WORKFLOW_POLICY_DEFAULTS[workflowId] || {
    require_distinct_signers: true,
    require_test_integrity: true,
    notes: "Unknown standard workflow names still fail closed on test integrity.",
  };
  return {
    ok: true,
    reasons: [],
    missing: [],
    workflow: layout.workflows[workflowId],
    defaults,
  };
}

function findSeatForRole(policy, factoryRole) {
  if (policy?.seats?.[factoryRole]) return factoryRole;
  const wanted = ROLE_MAP[factoryRole]?.qorhub_roles || [];
  for (const [seat, rule] of Object.entries(policy?.seats || {})) {
    if (Array.isArray(rule?.roles) && wanted.some((role) => rule.roles.includes(role))) {
      return seat;
    }
  }
  if (factoryRole === "lead") {
    for (const pool of [policy?.delegators, policy?.principals]) {
      const seat = pool && Object.keys(pool)[0];
      if (seat) return seat;
    }
  }
  return null;
}

export function mapFactorySeats(policy) {
  return {
    lead: findSeatForRole(policy, "lead"),
    builder: findSeatForRole(policy, "builder"),
    reviewer: findSeatForRole(policy, "reviewer"),
  };
}

function seatThumbprint(policy, seat) {
  if (!seat) return null;
  return (
    policy?.seats?.[seat]?.key_thumbprint ||
    policy?.delegators?.[seat]?.key_thumbprint ||
    policy?.principals?.[seat]?.key_thumbprint ||
    null
  );
}

export function applyFactoryPresetToPolicy(policy, opts = {}) {
  const next = {
    ...policy,
    seats: { ...(policy.seats || {}) },
    delegators: { ...(policy.delegators || {}) },
    principals: { ...(policy.principals || {}) },
  };
  const seats = mapFactorySeats(next);
  const leadSeat = seats.lead;
  const leadThumb = seatThumbprint(next, leadSeat);
  if (leadSeat && leadThumb) {
    next.delegators[leadSeat] = {
      ...(next.delegators[leadSeat] || {}),
      roles: Array.from(
        new Set([...(next.delegators[leadSeat]?.roles || []), "delegator", "principal"])
      ),
      key_thumbprint: leadThumb,
    };
    next.principals[leadSeat] = {
      ...(next.principals[leadSeat] || {}),
      roles: Array.from(
        new Set([...(next.principals[leadSeat]?.roles || []), "principal", "delegator"])
      ),
      key_thumbprint: leadThumb,
    };
    if (!next.seats[leadSeat]) {
      next.seats[leadSeat] = {
        roles: ["delegator", "principal"],
        key_thumbprint: leadThumb,
      };
    }
  }

  const resolved = resolveWorkflowPolicy(opts.workflow, opts.layout);
  if (!resolved.ok) return { ...resolved, policy: next, seats };

  if (resolved.defaults.require_distinct_signers) {
    next.require_distinct_signers = true;
  }
  if (resolved.defaults.require_test_integrity) {
    next.require_test_integrity = true;
  }
  if (opts.requireModelDiversity) {
    next.require_model_diversity = {
      reviewer_family: true,
      reviewer_vendor: true,
      approver_family: false,
      approver_vendor: false,
    };
  } else {
    next.require_model_diversity = normalizeDiversityPolicy(next);
  }
  next.taint_policy = normalizeTaintPolicy(next);
  next.require_delegation = next.require_delegation === true;
  next.require_intent_reverification = next.require_intent_reverification === true;
  next.require_passport = next.require_passport === true;
  next.emit_stamps = next.emit_stamps === true;
  next.require_test_integrity = next.require_test_integrity === true;

  return {
    ok: true,
    reasons: [],
    missing: [],
    policy: next,
    seats,
    workflow: resolved.workflow,
    defaults: resolved.defaults,
  };
}

export function evaluateFactoryPreset(opts = {}) {
  const layout = opts.layout || readOpenFactoryLayout(opts);
  if (!layout.ok) return layout;
  if (!opts.policy) {
    return fail(["FAIL_POLICY_MISSING_OR_INVALID"], ["policy"], { layout });
  }

  const applied = applyFactoryPresetToPolicy(opts.policy, {
    workflow: opts.workflow,
    layout,
    requireModelDiversity: opts.requireModelDiversity === true,
  });
  if (!applied.ok) return { ...applied, layout };

  const reasons = [];
  const missing = [];
  const seats = applied.seats;
  for (const role of OPENFACTORY_REQUIRED_ROLES) {
    if (!seats[role]) {
      reasons.push("FAIL_FACTORY_SEAT_UNMAPPED");
      missing.push(`${role}_seat`);
    }
  }

  const thumbs = {
    lead: seatThumbprint(applied.policy, seats.lead),
    builder: seatThumbprint(applied.policy, seats.builder),
    reviewer: seatThumbprint(applied.policy, seats.reviewer),
  };
  if (seats.lead && !thumbs.lead) {
    reasons.push("FAIL_FACTORY_SEAT_UNMAPPED");
    missing.push("lead_thumbprint");
  }

  const distinct = [thumbs.lead, thumbs.builder, thumbs.reviewer].filter(Boolean);
  if (distinct.length === 3 && new Set(distinct).size !== 3) {
    reasons.push("FAIL_FACTORY_SEATS_NOT_DISTINCT", "FAIL_SELF_APPROVAL_SAME_SIGNER");
  }

  const reviewerSeat = opts.reviewerSeat || null;
  const reviewerThumbprint = opts.reviewerThumbprint || null;
  if (reviewerSeat && seats.lead && reviewerSeat === seats.lead) {
    reasons.push("FAIL_LEAD_SELF_APPROVAL", "FAIL_SELF_APPROVAL_SAME_SIGNER");
  }
  if (reviewerThumbprint && thumbs.lead && reviewerThumbprint === thumbs.lead) {
    reasons.push("FAIL_LEAD_SELF_APPROVAL", "FAIL_SELF_APPROVAL_SAME_SIGNER");
  }
  if (
    opts.builderThumbprint &&
    thumbs.lead &&
    opts.builderThumbprint === thumbs.lead
  ) {
    reasons.push("FAIL_FACTORY_SEATS_NOT_DISTINCT", "FAIL_SELF_APPROVAL_SAME_SIGNER");
  }

  const details = {
    factory_dir: layout.factory_dir,
    source: layout.source,
    workflow: opts.workflow || null,
    seats,
    thumbprints: thumbs,
    role_map: ROLE_MAP,
    workflow_defaults: applied.defaults || null,
    require_model_diversity: opts.requireModelDiversity === true,
  };

  if (reasons.length > 0) {
    return { ...fail(reasons, missing, { layout, policy: applied.policy, details }) };
  }
  return {
    ok: true,
    reasons: [],
    missing: [],
    layout,
    policy: applied.policy,
    details,
  };
}

export function buildFactoryPolicy(opts = {}) {
  const layout = opts.layout || readOpenFactoryLayout(opts);
  if (!layout.ok) return layout;
  const workflow = opts.workflow || "feature";
  const resolved = resolveWorkflowPolicy(workflow, layout);
  if (!resolved.ok) return { ...resolved, layout };

  const leadThumb = opts.leadThumbprint || "qorkey:sha256:REPLACE_WITH_LEAD_THUMBPRINT";
  const builderThumb = opts.builderThumbprint || "qorkey:sha256:REPLACE_WITH_BUILDER_THUMBPRINT";
  const reviewerThumb =
    opts.reviewerThumbprint || "qorkey:sha256:REPLACE_WITH_REVIEWER_THUMBPRINT";

  const policy = {
    schema_version: POLICY_SCHEMA_V1,
    require_distinct_signers: true,
    require_test_integrity: resolved.defaults.require_test_integrity === true,
    delegators: {
      lead: {
        roles: ["delegator", "principal"],
        key_thumbprint: leadThumb,
      },
    },
    principals: {
      lead: {
        roles: ["principal", "delegator"],
        key_thumbprint: leadThumb,
      },
    },
    seats: {
      lead: {
        roles: ["delegator", "principal"],
        key_thumbprint: leadThumb,
      },
      builder: {
        roles: ["builder"],
        key_thumbprint: builderThumb,
      },
      reviewer: {
        roles: ["reviewer"],
        key_thumbprint: reviewerThumb,
      },
    },
  };
  if (opts.requireModelDiversity) {
    policy.require_model_diversity = {
      reviewer_family: true,
      reviewer_vendor: true,
    };
    if (opts.builderModelFamily) policy.seats.builder.model_family = opts.builderModelFamily;
    if (opts.builderModelVendor) policy.seats.builder.model_vendor = opts.builderModelVendor;
    if (opts.reviewerModelFamily) policy.seats.reviewer.model_family = opts.reviewerModelFamily;
    if (opts.reviewerModelVendor) policy.seats.reviewer.model_vendor = opts.reviewerModelVendor;
  }
  return {
    ok: true,
    reasons: [],
    missing: [],
    layout,
    workflow: resolved.workflow,
    defaults: resolved.defaults,
    policy,
  };
}
