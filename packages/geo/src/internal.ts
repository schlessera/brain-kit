/**
 * First-party implementation sharing for brain-kit packages. Not a supported
 * API: no compatibility guarantee, and consumers must use the same lockstep
 * version. See docs/decisions/public-export-boundary.md.
 */
export { MAX_ROUTE_BYTES } from "./limits.js";
export {
  rasterizeSvg,
  SVG_RASTER_LIMITS,
  type SvgRaster,
  type SvgRasterRefusal,
} from "./server/svg-raster.js";
