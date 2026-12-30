# Reporting fixtures

Bodies for what `boards/` cannot hold: what a **healthy** board serves on a day
it has nothing to offer, and the pages the board audit (#1713) needs for the
states no capture shows.

`boards/` is captured markup — a verbatim slice of what a real site answered on
2026-09-22, which is what makes it evidence. These are not captured, and saying
so is the point. You cannot go and record a day on which Remotive had no jobs
in a category, and waiting for one is not a test strategy. So each file here is
**constructed**, in the shape its board's adapter reads.

Nothing here stands in for real markup, and no claim about how a site behaves
rests on these files. The four `-postings` feeds show that an adapter's fields
reach the store. They do not show that the live feed still has that shape.

| File | What it is |
| --- | --- |
| `interstitial.html` | A challenge page. Not any board's markup — the body every adapter is fed to prove it reports rather than shrugs. |
| `remoteok-empty.json` | The RemoteOK feed: its legal notice and no postings behind it. |
| `remoteok-drifted.json` | The same feed with postings whose `position`/`company` have been renamed. |
| `remotive-empty.json` | A Remotive category answering with `"jobs": []`. |
| `remotive-drifted.json` | The same envelope with records whose `title`/`company_name` have been renamed. |
| `workingnomads-empty.json` | The Working Nomads endpoint answering with a bare `[]`. |
| `workingnomads-drifted.json` | The same array with records whose `title`/`company_name` have been renamed. |
| `weworkremotely-empty.rss` | A valid feed document with a channel and no `<item>`s. |
| `jobgether-empty.json` | The `/api/v1/jobs` envelope with an empty `jobs` array. |
| `remoteok-maintenance.json` | Valid JSON that is not the RemoteOK feed. Produces no entries, exactly as an empty feed does. |
| `remoteok-null-records.json` | The legal notice followed by unusable records. The feed **has** records; it is corrupt, not empty. |
| `remotive-unusable-record.json` | A posting whose `job_type` is an object, so mapping it throws after the response arrived. |
| `weworkremotely-attributed-items.rss` | A **populated** feed whose `<item>` tags carry an attribute. `parseRssItems` used to match the bare tag and skip them all (#2497). It must yield both postings. |

| `remoteok-postings.json`, `remotive-postings.json`, `workingnomads-postings.json`, `weworkremotely-postings.rss` | Two complete postings in each feed's shape, from fictional employers. The words the audit scores are only in the descriptions. |
| `builtin-drifted.html`, `nodesk-drifted.html`, `dice-drifted.html` | A card that satisfies the board's ready selector and gives its extractor no posting. |
| `detail-malformed.html` | A job page whose JSON-LD does not parse. |
| `detail-no-description.html` | A job page whose `JobPosting` has no description. |
| `robots-allowed.txt`, `robots-refused.txt`, `robots-detail-refused.txt` | A robots.txt that allows everything, refuses everything, or refuses only the job pages. They show how an answer is handled, not what any site's policy is. |

The `-empty` and `-drifted` feed pairs are the same envelope and produce the same row
count — zero. An adapter that decides on the count alone cannot tell them apart,
which is why it does not: see `PageLedger.read` in
`src/adapters/base.ts`.

`remoteok-maintenance.json`, `remoteok-null-records.json`,
`remotive-unusable-record.json` and, with its titles renamed by the test,
`weworkremotely-attributed-items.rss` are the near misses, and they are here
because review found them rather than because they were predicted. Each produces
zero rows off a 200 that is not an empty listing, and each would have been
reported as one by a check that asked a slightly easier question — "is this
JSON?" instead of "is this the feed's envelope?"; "is there a channel?" instead
of "is there a channel and no item markup at all?"; "is there anything I can
use?" instead of "is there anything here?". `remotive-unusable-record.json` is
the odd one out: it is read alongside four empty categories, and what it proves
is that a page that arrived and could not be read is not outvoted by the pages
that were genuinely empty.

The employers in these files are fictional and carry no relationship to the real
postings in `boards/`.

## Boards with no file here

`simplyhired`, `remotelyde` and the three browser boards have
no empty-state fixture, because none of them has a captured no-results marker to
build one from. Their adapters therefore claim no empty state at all, and report
a served page they read nothing off as drift. That is the safe direction, and
each adapter says so at the call site.
