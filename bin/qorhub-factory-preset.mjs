#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import {
  buildFactoryPolicy,
  readOpenFactoryLayout,
  resolveWorkflowPolicy,
} from "../src/openfactory-preset.mjs";

function printHelp() {
  process.stderr.write(`qorhub-factory-preset — Map an OpenFactory factory/ directory onto QorHub seats

Usage:
  qorhub-factory-preset inspect [--factory-dir <dir>] [options]
  qorhub-factory-preset policy --workflow <bug|feature|review|upkeep> [options]
  qorhub-factory-preset init --workflow <bug|feature|review|upkeep> [options]

Options:
  --cwd <dir>                    Git worktree (default: current directory)
  --factory-dir <dir>            OpenFactory factory directory (default: factory or .factory)
  --policy-ref <ref>             Read factory/ from a Git ref
  --workflow <name>              Workflow whose policy defaults to apply
  --lead-thumbprint <id>         Lead seat key thumbprint
  --builder-thumbprint <id>      Builder seat key thumbprint
  --reviewer-thumbprint <id>     Reviewer seat key thumbprint
  --require-model-diversity      Require distinct builder/reviewer model family and vendor
  --builder-model-family <name>  Optional builder model family pin
  --builder-model-vendor <name>  Optional builder model vendor pin
  --reviewer-model-family <name> Optional reviewer model family pin
  --reviewer-model-vendor <name> Optional reviewer model vendor pin
  --out <file>                   Write policy JSON (init default: .qorhub/sod-policy.json)
  --json                         Emit structured JSON (default)
  --help                         Show this help
`);
}

function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--cwd") opts.cwd = argv[++i];
    else if (arg === "--factory-dir") opts.factoryDir = argv[++i];
    else if (arg === "--policy-ref") opts.policyRef = argv[++i];
    else if (arg === "--workflow") opts.workflow = argv[++i];
    else if (arg === "--lead-thumbprint") opts.leadThumbprint = argv[++i];
    else if (arg === "--builder-thumbprint") opts.builderThumbprint = argv[++i];
    else if (arg === "--reviewer-thumbprint") opts.reviewerThumbprint = argv[++i];
    else if (arg === "--require-model-diversity") opts.requireModelDiversity = true;
    else if (arg === "--builder-model-family") opts.builderModelFamily = argv[++i];
    else if (arg === "--builder-model-vendor") opts.builderModelVendor = argv[++i];
    else if (arg === "--reviewer-model-family") opts.reviewerModelFamily = argv[++i];
    else if (arg === "--reviewer-model-vendor") opts.reviewerModelVendor = argv[++i];
    else if (arg === "--out") opts.out = argv[++i];
    else if (arg === "--json") opts.json = true;
    else if (arg.startsWith("-")) throw new Error(`Unknown argument: ${arg}`);
    else opts._.push(arg);
  }
  return opts;
}

try {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || opts._.length === 0) {
    printHelp();
    process.exit(opts.help ? 0 : 1);
  }
  const command = opts._[0];
  const cwd = opts.cwd || process.cwd();
  const layout = readOpenFactoryLayout({
    cwd,
    factoryDir: opts.factoryDir,
    policyRef: opts.policyRef,
  });

  if (command === "inspect") {
    process.stdout.write(JSON.stringify(layout, null, 2) + "\n");
    process.exit(layout.ok ? 0 : 1);
  }

  if (command === "policy" || command === "init") {
    if (!layout.ok) {
      process.stdout.write(JSON.stringify(layout, null, 2) + "\n");
      process.exit(1);
    }
    if (!opts.workflow) throw new Error(`${command} requires --workflow`);
    const resolved = resolveWorkflowPolicy(opts.workflow, layout);
    if (!resolved.ok) {
      process.stdout.write(JSON.stringify(resolved, null, 2) + "\n");
      process.exit(1);
    }
    const built = buildFactoryPolicy({
      cwd,
      factoryDir: opts.factoryDir,
      policyRef: opts.policyRef,
      layout,
      workflow: opts.workflow,
      leadThumbprint: opts.leadThumbprint,
      builderThumbprint: opts.builderThumbprint,
      reviewerThumbprint: opts.reviewerThumbprint,
      requireModelDiversity: opts.requireModelDiversity,
      builderModelFamily: opts.builderModelFamily,
      builderModelVendor: opts.builderModelVendor,
      reviewerModelFamily: opts.reviewerModelFamily,
      reviewerModelVendor: opts.reviewerModelVendor,
    });
    if (!built.ok) {
      process.stdout.write(JSON.stringify(built, null, 2) + "\n");
      process.exit(1);
    }
    if (command === "init") {
      const outPath = path.resolve(cwd, opts.out || path.join(".qorhub", "sod-policy.json"));
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, JSON.stringify(built.policy, null, 2) + "\n");
      process.stdout.write(
        JSON.stringify({ path: outPath, workflow: opts.workflow, policy: built.policy }, null, 2) +
          "\n"
      );
    } else {
      process.stdout.write(JSON.stringify(built, null, 2) + "\n");
    }
    process.exit(0);
  }

  throw new Error(`Unknown command: ${command}`);
} catch (err) {
  process.stderr.write(`[qorhub-factory-preset] error: ${err.message}\n`);
  process.exit(1);
}
