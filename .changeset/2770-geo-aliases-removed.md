---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": patch
---

**Breaking:** `@schlessera/brain-ui-sdk/server` no longer re-exports names from `@schlessera/brain-geo`. Import them from the geo package; nothing else about them changes.

- From `@schlessera/brain-geo`: `OSM_ATTRIBUTION`, `clipLine`, `closeAgainstViewport`, `closedRings`, `detailFor`, `prepare`, `prepareLand`, `signedArea`, `simplify`, `stitch`, `toleranceMetres`, `geoConfigSchema`, and the types `BBox`, `Coord`, `CoastlineConfig`, `CoastlineRequest`, `CoastlineResult`, `FetchLike`, `LandOptions`, `MapDetail`, `GeoConfig`, `GeoConfigInput`.
- From `@schlessera/brain-geo/server`: `fetchCoastline`.
