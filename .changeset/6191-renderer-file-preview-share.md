---
"@schlessera/brain-ui-react": patch
---

A file whose extension a content renderer claims now opens in Preview and offers the file share set, whichever pack draws it (#6191). Before, only `.mmd` and `.mermaid` paths did: a module file type such as `.diagram.yaml` opened on the Raw tab and had no share action. The file viewer's default view and its share options now ask the same renderer registry and server declarations as its Preview tab. A drawn file shares an image (PNG), a PDF, a vector SVG, its source text and its source file, all built from the pack's static entry in the print theme. A Mermaid file keeps the same five options; its source option is now labelled "Source text".
