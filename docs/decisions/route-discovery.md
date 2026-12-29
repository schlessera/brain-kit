# Public route discovery for private trips

The [2026-10-07 ruling](https://github.com/schlessera/brain-kit/issues/1103)
permits a bounded lookup of Outdooractive metadata for private use. This
extends the [travel module](travel-module.md) while preserving the
[route import ruling](https://github.com/schlessera/brain-kit/issues/568)
and [scraping policy](scraping-politeness.md).

## Usage boundary

A permitted route page can contain the very geometry the source bars
automated clients from downloading. Discovery reads the name, measurements,
difficulty, explicitly stated shape, region and start point. It never follows
a route's JSON-LD `geo.line`, fetches a download or uses an API, login or
rendered search. The user exports a GPX and imports the local file separately.
An affirmative usage signal cannot override a disallowed path.

Candidates include source links and Outdooractive attribution. Keep the list
in the session. Only the chosen route's facts, link and credit may go into a
trip note. Descriptions, reviews, author text and photos stay on the site.
This boundary avoids archiving the catalogue or redistributing its content.

## Bounded coverage

Match the place against the per-activity geography sitemaps, including
translated names. When configured, geocoding supplies candidate bounds.
Check the travel-guide centre and drop routes starting outside the matched
bounds. A name alone can be ambiguous, so ask the user to choose.

Geography URLs and region names are the sole catalogue cache exception.
Seven days in the OS user cache avoids repeatedly downloading the same
sitemaps and keeps them out of the brain. Never cache route content.
Start from one region's curated links and follow at most three subregions
if filters leave fewer than twenty matches. Stop at twenty matches or
thirty fetches, excluding robots.txt and cache hits, and flag partial coverage.
The public pages suffice without a route sitemap or JavaScript search.
