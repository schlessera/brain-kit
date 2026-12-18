---
"@schlessera/brain": minor
---

`brain_read`, `brain_read_many`, pi's `brain_read` and `brain read --section` accept a unique leading label for a section (#5706). When no heading equals `section`, a label that leads a heading's text up to a boundary selects it: `J` selects `J. Logistics` but not `Jobs`, `2` selects `2. Calypso` but not `20. Scheria`, and `E` does not select `École`. Every value that resolved before resolves to the same section, and an unknown one keeps its error byte for byte. A label that leads several different headings is an error naming only those headings; in `brain_read_many` it is `section_not_found` with `headings` listing them. `brain module lint` still requires a README's exact `MCP tools` heading.
