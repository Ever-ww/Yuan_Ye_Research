# Third-Party Browser Libraries

NoteDiscovery serves every JavaScript and CSS library from its own `/static/vendor/`
path instead of a public CDN. This means:

- **The app works offline** — air-gapped networks, LAN-only installs and internet
  outages no longer break the editor. Previously the UI would not render at all
  without internet, because both the Markdown parser and the UI framework were
  remote. Downloadable HTML exports are the exception, see
  [Known gap](#known-gap-downloadable-html-exports).
- **No third-party requests** — your browser never discloses your IP address or
  the page you are on to jsdelivr, cdnjs or unpkg.
- **No supply-chain exposure to CDNs** — a compromised CDN cannot inject code
  into an app that holds all of your notes.
- **Immune to CDN changes** — pinned versions cannot be moved or removed
  upstream.

## What is bundled

| Library | Version | Licence | Purpose |
|---------|---------|---------|---------|
| [Tailwind CSS](https://tailwindcss.com) | 3.4.17 | MIT | UI styling |
| [Alpine.js](https://alpinejs.dev) | 3.14.1 | MIT | UI reactivity |
| [marked](https://marked.js.org) | 12.0.2 | MIT | Markdown parsing |
| [DOMPurify](https://github.com/cure53/DOMPurify) | 3.0.8 | Apache-2.0 | HTML sanitisation (XSS prevention) |
| [MathJax](https://www.mathjax.org) | 3.2.2 | Apache-2.0 | LaTeX math rendering |
| [highlight.js](https://highlightjs.org) | 11.9.0 | BSD-3-Clause | Code syntax highlighting |
| [Mermaid](https://mermaid.js.org) | 11.12.2 | MIT | Diagram rendering |
| [vis-network](https://visjs.github.io/vis-network/docs/network/) | 9.1.9 | Apache-2.0 | Graph view |
| [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) | 1.4.4 | MIT | QR codes for share links |

Total footprint is about 13 MB, dominated by MathJax's web fonts and Mermaid's
per-diagram chunks.

DOMPurify is dual-licensed Apache-2.0 OR MPL-2.0, and vis-network is
dual-licensed Apache-2.0 OR MIT. Both are taken under Apache-2.0.

All of these licences are permissive and compatible with NoteDiscovery's own MIT
licence. None of them is copyleft, and none places any requirement on your notes
or on how you deploy the app.

Apache-2.0 additionally requires redistributing an upstream `NOTICE` file where
one exists. None of the Apache-2.0 libraries above ships one (checked against the
published packages for the exact pinned versions), so the licence texts we
include are sufficient.

One non-library asset is served locally for the same reason:
`frontend/pikapods-run-button.svg` is PikaPods' own deploy button, kept here so
that opening Settings does not fetch an image from them. It is their brand asset
and is used only to link to them.

## How the files get there

The libraries are **not committed to this repository**. `scripts/vendor_assets.py`
downloads them from pinned versions, and `scripts/vendor_lock.json` records a
SHA-256 for every artefact so a download that does not match what was pinned is
rejected rather than installed.

- **YY** - The Windows launcher prepares the libraries automatically. For manual setup, run `npm.cmd run setup:note` from the [YY project root](../../../../README.md).
- **Source installs** — `run.py` runs the script automatically on first start.
  It needs internet that one time; afterwards it is a no-op.

Each library is placed in `frontend/vendor/<library>/` together with its upstream
`LICENSE` file, and `frontend/vendor/THIRD_PARTY_NOTICES.md` indexes the lot.
The Windows package also includes notices for components embedded in those
libraries. See the [bundled component notices](../../../../resources/licenses/note/THIRD_PARTY_BUNDLED.txt)
or `app/runtime/yy-note/THIRD_PARTY_BUNDLED.txt` in the portable build.

## Browser bundle review

The supplement identifies the reviewed npm archives by package, version and
SHA-256. It retains the upstream license and copyright text. Identical texts
are grouped. Where an archive supplies no license file, the supplement
identifies the source of the license statement and attribution.

- For [Mermaid 11.12.2](https://registry.npmjs.org/mermaid/-/mermaid-11.12.2.tgz),
  the 74 shipped JavaScript files match the locked package byte for byte.
  Their corresponding source maps identify 54 external package/version
  pairs, including [Cytoscape.js](https://github.com/cytoscape/cytoscape.js/blob/v3.33.1/LICENSE)
  and [d3-selection](https://raw.githubusercontent.com/d3/d3-selection/v3.0.0/LICENSE).
  The supplement also covers the parser and URI handling in webpack sources.
- The vis-network standalone source map and [version lock](https://github.com/visjs/vis-network/blob/v9.1.9/package-lock.json)
  identify the extra libraries in its UMD build. See
  `app/dist/frontend-LICENSES.txt` for core-js and regenerator.
- The [Alpine.js lock](https://github.com/alpinejs/alpine/blob/v3.14.1/package-lock.json)
  supplies the Vue package versions. The Tailwind Play CDN script identifies
  PostCSS 8.4.49 directly. Other Tailwind attributions are precautionary and
  use the [upstream lock](https://github.com/tailwindlabs/tailwindcss/blob/v3.4.17/package-lock.json).
  The CDN script has no complete source map in the package, so these are
  reference versions rather than a complete inventory of its internals.

The normal Windows build checks the reviewed files offline after setup.
When updating a library, compare its shipped code with the pinned release,
review the corresponding source maps, and look for license files and NOTICE
files in each component's own archive. Update the supplement and the reviewed
hashes in [note-licenses.mjs](../../../../scripts/note-licenses.mjs) together.
The source lock and supplement are UTF-8 with line endings normalized to LF.
The distribution hash covers sorted vendor-relative paths using forward
slashes. For each selected file it includes the path, one NUL byte, the
lowercase SHA-256 of the original file bytes and one LF. Font files have
their own checks. Run `node --test tests/windows/note-licenses.test.mjs`
after preparing Note, then verify the extracted Windows package.

## Working with it

```bash
# Download anything missing (safe to re-run; skips what is already correct)
python scripts/vendor_assets.py

# Verify without touching the network, e.g. in CI
python scripts/vendor_assets.py --check

# Re-download everything from scratch
python scripts/vendor_assets.py --force
```

To upgrade a library, edit its version in `scripts/vendor_assets.py`, then:

```bash
python scripts/vendor_assets.py --force --update-lock
```

This refreshes the pinned hashes. Review the resulting `vendor_lock.json` diff
before committing it, since it is the record of exactly what users will receive.

## Known gap: downloadable HTML exports

A downloaded export is the one page that still loads from CDNs, deliberately: it
is meant to be a portable single file that renders on a machine with no access to
your NoteDiscovery server, so pointing it at `/static/vendor/` would make it
*less* portable, not more. The trade-off is that an exported file needs internet
to render maths, diagrams and syntax highlighting. Inlining ~13 MB into every
export is the only alternative that would be truly self-contained.

Everything served by the instance itself uses the vendored copies, including
shared links (`/share/<token>`) and the print preview. Both are produced by
`generate_export_html()` in `backend/export.py`, which switches on its
`local_assets` argument. The CDN versions are pinned to match the vendored ones,
so a note renders the same either way.
