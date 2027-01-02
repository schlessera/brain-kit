# Fonts for drawing an attached SVG

IBM Plex Sans Regular and Medium with their [license](OFL.txt), the same files
as `packages/geo/assets`, whose README names their source and digests. The host
sets the text of an attached SVG in them, so a drawing never depends on, or
reads, the fonts of the machine (`rasterizeSvg`,
`packages/ui-server/src/attachments/svg-raster.ts`).
