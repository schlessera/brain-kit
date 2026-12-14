# Epic #2079 closing evidence

This evidence branch is never merged. Captures were made on 2026-12-14 from main
`0a7b1373c9`, using the real `AppShell` + `ChatPage` against the real ui-server.
No provider or key was involved: a scripted backend streams the assistant reply
in place of a model.

- `@schlessera/brain-module-diagrams` is enabled in an Odysseus fixture brain.
  Its client and static packs are registered the way a deployment build
  registers them.
- `/api/render` runs the shipped `@schlessera/brain-render-puppeteer` renderer.
- Everything runs in the pinned Playwright image
  (`mcr.microsoft.com/playwright@sha256:eff16c30…`, Playwright 1.63.0, plus
  bubblewrap for the host worker boundary), with `--network=none`.

| File | What |
| --- | --- |
| `chat-<browser>-{light,dark}.png` | Agent message with a ```` ```diagram ```` fence, after the real Settings → Theme toggle |
| `figure-<browser>-{light,dark}.png` | The same message, cropped |
| `print-<browser>-from-dark.png` | Print media emulation, starting from the dark theme |
| `print-chromium-browser-page1.png` | Chromium `page.pdf` (browser print) rasterised with pdf.js |
| `share-<browser>-diagram-page1.png` | Message share → PDF, through the real `/api/render`, rasterised |
| `share-<browser>-mermaid-and-diagram-page1.png` | Share → PDF of one message holding a Mermaid chart and a diagram |
| `chat-<browser>-mermaid-and-diagram-dark.png` | That message in chat |
| `file-viewer-chromium-*.png` | File-viewer default for `.mmd` vs `.diagram.yaml` (#6191) |
| `capture-log.txt`, `file-viewer-log.txt` | Computed colours, response status and bytes |

To reproduce: `evidence/2079/harness/run.sh capture.mjs` (and `files.mjs`),
after `bun install --frozen-lockfile && bun run build`.
