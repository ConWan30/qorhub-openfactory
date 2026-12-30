# QorHub Factory dashboard

Static, read-only viewer for `qorhub-openfactory/gate-decision/v1` output.
It does not verify signatures, re-run policy, or sign in.

## Open it

From the repository root:

```bash
python3 -m http.server 4173 --directory dashboard
```

Then open `http://127.0.0.1:4173/`.

The page also works from `dashboard/index.html` via `file://` because the
sample bundle is embedded in `dashboard/data/sample-data.js`.

No build step is required. This is a static site: HTML, CSS, and JavaScript.
Motion is CSS and a short count-up. Browsers that request reduced motion
get the same layout without animation.

## Sample data

`dashboard/data/factory.json` and `dashboard/data/sample-data.js` are
generated from the repo demo scenarios:

```bash
node dashboard/generate-sample.mjs
```

## Point it at real gate output

1. Run `qorhub-gate --json > decision.json` in a reviewed worktree.
2. Open the dashboard and use **Load gate JSON**.
3. A single `gate-decision/v1` document is accepted. A bundle of the form
   `{ "releases": [ { "id", "title", "decision", "receipts" } ] }` shows a
   pipeline of several releases.

The viewer labels itself as a display of gate output. Treat `qorhub-gate`
as the authority.
