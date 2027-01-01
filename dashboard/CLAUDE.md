# CLAUDE.md: dashboard/

The dashboard is a Next.js App Router app. Its pages are client components that poll the daemon's
API through `app/lib/api.ts`. It never opens SQLite, jobs run the same whether it is up or not,
and anything it changes goes through a `POST` to the API. The API side of everything described
here is in `src/api/CLAUDE.md`.

## After any change

1. Build it: `npm --prefix dashboard run build`.
2. Run `node dashboard/scripts/mobile-check.mjs` and keep it green.
3. Run `node dashboard/scripts/visual-check.mjs`, then open the screenshots it writes to
   `dashboard/scripts/visual-out/` and look at them.
4. If the surface changed, update `dashboard/scripts/_dashboard-harness.mjs` in the same change
   (see "The harness file is a living artifact").
5. Restart it so the change is live:
   `npm --prefix dashboard run build && launchctl kickstart -k gui/$(id -u)/com.ryankrol.localjobs-dashboard`.
   Restarting the dashboard never touches running jobs, so it needs no guard.

Both checks are hermetic (`next start` plus synthetic `/api/**` fixtures, no daemon, no SQLite, no
paid calls). They need a browser, so they run locally and in the build loop, not in CI.

## Mobile

Every page has to survive a phone-width viewport (about 402px) with no horizontal page overflow
and nothing crossing the edge of its container. All responsive rules live in the
`@media (max-width: 640px)` block in `app/globals.css`: wide tables scroll inside their `.panel`
(`.panel:has(> table){overflow-x:auto}`), dense grids collapse, `.kv` blocks stack.
`mobile-check.mjs` measures overflow and box spill at that width. It runs in one colour mode only
(whichever the harness seeds), so look at the other mode by hand when a change touches colour.

## Visual confirmation

A UI element can pass `tsc`, the unit suite, the build and mobile-check and still never be
painted. The gate padlock once shipped that way: present in the DOM, invisible on screen, because
every check was structural. So any change to what the dashboard renders needs a look at real
screenshots.

`visual-check.mjs` loads every page at a desktop viewport, waits for polled content (a selector
wait plus a 1 to 5 second settle) and saves a PNG per page. It asserts nothing about appearance:
no golden images, no baselines, no pixel diffs. It fails only on a hard error (a page did not
load, a wait selector never appeared, a console error). The judgement is yours: confirm the thing
you changed is visible, and that nothing is blank, overlapping or clipped.

## The harness file is a living artifact

The page list, the fixtures, the theme seeding and the interaction flows live in one file,
`dashboard/scripts/_dashboard-harness.mjs`, shared by both checks. `PAGES` is one baseline shot
per route. `FLOWS` adds shots of states that need an interaction first (a collapsed section
expanded, a popover opened): each is `{ name, path, actions(page) }` and drives Playwright before
the screenshot.

Any change to the UI surface must update that file in the same change: a new page, a workflow or
gate added or removed, UI removed, or a new interactive state worth seeing. A stale `PAGES`,
`FLOWS` or fixture is a bug in the same way stale docs are. The build loop injects the
look-at-the-screenshots step for `facets.layer == ui` tasks and exempts these script files from
its scope gate, so keeping them current is never punished.

## Test ports

Each hermetic check binds its own port: `mobile-check` 4796, `nav-check` 4797, `visual-check`
4798 (override with `MOBILE_CHECK_PORT`, `NAV_CHECK_PORT`, `VISUAL_CHECK_PORT`). The band is
deliberately unique to this repo and off the common 4799, because a second build loop on the same
Mac (the `ryankrol.co.uk` loop's visual check defaults to 4799) otherwise collides on `next start`
with intermittent `EADDRINUSE` and launch timeouts. If you add another local loop, give it its own
band and check every surface that names a port.

## Appearance

One theme, one font, and a light / dark / system switch.

- All colours and fonts are `:root` custom properties in `app/globals.css`. The look is fixed: the
  "sunny 8-bit" palette and the Baloo 2 face, loaded once through `next/font/google` in
  `layout.tsx`. There is no theme or font picker.
- The tab icon is an 8-bit gear with a play button cut out, in the theme's amber on charcoal. Next.js
  picks it up by filename from `app/`: `icon.svg` (the master), `favicon.ico` (16, 32 and 48 px) and
  `apple-icon.png` (180 px, square because iOS rounds the corners). Change all three together.
- The header button (`ThemeControls` and `useMode` in `app/ui.tsx`) cycles Dark, Light, System and
  stores the choice as `localjobs.mode`. It sets `data-mode` on `<html>` to `light` or `dark`. In
  System, which is also the default, it follows the OS `prefers-color-scheme` live.
- `:root` carries the dark palette and a `[data-mode="light"]` rule overrides it.
- An inline script in `layout.tsx` sets `data-mode` before first paint so there is no flash.
  `resolveMode` in `ui.tsx` is the pure mapping from the stored choice to the attribute.
- Logs keep a fixed dark-terminal palette (`--logs-*`), never overridden by light mode.

Keep colour and font CSS in `globals.css`, the switch and its hook in `ui.tsx`, and font loading
plus the pre-paint script in `layout.tsx`. Do not introduce a second styling system: wrap the
existing `globals.css` class idiom.

SQLite datetimes arrive as UTC strings without a `Z`. `app/ui.tsx` appends the `Z` when parsing.
Keep that.

## Shared components: reuse, do not re-implement

Common elements live in `app/components/` and `app/ui.tsx` (`StatusBadge`, `ThemeControls`,
`StuckPopover`, and so on). New UI reuses them. When you add a reusable element, put it in
`app/components/`, not inline in a page, and add it to this list.

| Component | What it is for |
|---|---|
| `RunButton` | The workflow run button (`.btn.btn-run`). Props: `isRunning` (disabled, shows "Running…"), `busy` (disabled, shows "Started…" while the click is in flight), `onClick`, `label` / `runningLabel`, `className` |
| `Pill` | Any label or chip (`.pill`). `kind` adds the modifier class. Kinds in `globals.css`: `on` / `off`, `reviewed` / `unreviewed`, `done`, `failed`, `buildable`, `human`, `dep-waiting`, `paid` / `free`. Never a bare `<span className="pill …">` |
| `CategoryTable` | One labelled group on a page that groups a list into sections (`workflows/page.tsx`, `integrations/page.tsx`). Owns the `.panel`, the `<h2>` and the table head. Props: `label`, `columns: { key, label, align?, width? }[]`, `tableClassName?`, and `children` for the `<tbody>`. Stacked instances are spaced by the existing `.panel + .panel` rule |
| `DagFlow` | The workflow graph. Draws a padlock per gate on the edge it guards, linking to the gate's page. An edge that skips a column on the same row is routed around the nodes in between (down into the gap under the top row) with its padlock on the detour; drawn straight through, the line was hidden and its padlock stacked on another |
| `WorkflowOutputSection` | The Output section of a workflow page (see below) |
| `StageIoPanel` | The Inputs & Outputs panel of a run page (see below) |
| `RunTimeline` | The Timeline panel of a run page (see below) |
| `OutputRenderer` | `renderOutputBody` and `OUTPUT_RENDERERS`: the one format-keyed renderer for an output file (see below) |
| `IgnoredSection` | The "Ignored (N)" panel chrome used by the two managers. Props: `count`, `subtitle`, `children` (each manager supplies its own table). Styles: `.ignored-section*` |
| `RecsManager<T>` | The per-title recommendation list manager. Configured by a `RecsManagerConfig<T>` (`heading`, `noun`, `tmdbPath`, `fetchData`, `ignore`, `unignore`, `unignoreBulk`). `page.tsx` defines `MOVIE_RECS_CONFIG` and `TV_RECS_CONFIG`. Uses `recSort.ts`, `SortTh`, `IgnoredSection`, `useAction` |
| `GroupedManager<T, GK, D>` | The grouped list manager: a group header with "Ignore all" / "Un-ignore all" when the group has more than one item, then per-item rows. Configured by a `GroupedManagerConfig` (heading, fetch and shape accessors, `groupBy`, `renderGroupLabel`, columns, `renderCells`, summary and empty text, per-item and per-group ignore functions). `page.tsx` defines `MOVIE_GAPS_CONFIG` (`groupByCollection`) and `MISSING_SEASONS_CONFIG` (`groupByShow`) |
| `useAction` | The hook both managers use for every ignore / unignore handler. `useAction<K>(refetch)` returns `{ busy, err, run }`; `run(key, fn)` sets busy, awaits `fn`, refetches, and records an error. `key` is the row id (or `true` for a flat bulk action), so `disabled={busy === key}` works at each call site. One instance per independent busy dimension. Guards against `setState` after unmount |
| `StuckPopover` (in `ui.tsx`) | The stuck-items table with per-item Unstick / Ignore and bulk "Unstick all" / "Ignore all" (confirm first). Props: `items`, `scope?` (`all`, a job, or a workflow), `onClose`, `onAction`. Reuses `.db-modal-overlay` / `.db-modal` plus `.stuck-popover` and `.stuck-popover-bulk` |

The two managers render for `movie-recommendations`, `tv-recommendations`, `missing-movies` and
`missing-tv-seasons`. Those four are in the `WORKFLOWS_WITH_SPECIFIC_MANAGERS` set in
`workflows/[name]/page.tsx`, which excludes them from the generic Output section. Add a new
dedicated manager to that set.

### Group-level "Ignore all" is not a standing rule

"Ignore all" on a collection or a show ignores the item keys surfaced right now, after a confirm.
A new key that appears in a later run (a fourth film in the collection, a new missing season)
surfaces fresh. Never persist a collection-level "ignored" flag. The client helpers are
`api.ignoreMovieGapBulk(tmdbIds)` and `api.missingSeasonsIgnoreBulk(items)` in `app/lib/api.ts`.
Each manager's ignored table has
a per-row "Un-ignore" button; an un-ignored item reappears on the next 5 second poll.

### Empty states

A "nothing here yet" message goes inside a panel:
`<div className="panel"><p className="empty-state-panel">…</p></div>`, not a bare
`<p className="muted">` floating on the page. `.empty-state-panel` centres a short sentence in
its panel. (`.io-empty-state` is an older class specific to the I/O panel; leave it.)

## The Output section of a workflow page

`WorkflowOutputSection` shows what a workflow produces, from
`GET /api/workflows/:name/output-items`:

- **Artifact cards** (`ProductArtifacts`, the same cards the run page uses): the latest artifact
  each output of the workflow's product stage committed, with the run that committed it.
- **An item list** under the cards, when the product stage keeps a ledger: its `success` rows,
  newest first, each listed once, with a "View" button when the row records a file.

The list is always paged (`limit`, `offset`, `total`) and further pages load on scroll through the
shared `LoadMoreSentinel`. A workflow with tens of thousands of items (plex-rename) must never
render them all up front. Nothing needs wiring for a new workflow: what its product stage declares
appears here.

"View" fetches `GET /api/workflows/:name/output?job=&key=` and opens the content in a popover.

## Rendering an output file

`renderOutputBody(result)` in `app/components/OutputRenderer.tsx` is the single dispatch, keyed by
the item's declared `format` (`markdown` when unset). Call it; never hand-roll another dispatch.
Both the Output section popover and the run page's I/O popover use it. Before it existed each had
its own copy, and one of them ignored `format` and collapsed a pretty-printed JSON file into one
paragraph.

| Format | Renderer |
|---|---|
| `markdown` | `MarkdownOutputBody`: a frontmatter header plus `react-markdown`, without `rehype-raw`, so raw HTML in a file is shown, not run |
| `json` | `JsonOutputBody`: parsed and pretty-printed in a monospace `<pre>`, raw content if it does not parse |
| `text`, and any unknown format | `RawOutputBody`: plain monospace, whitespace preserved |
| `size-table` | `SizeTableOutputBody`: plex-space-saver's proportional bar per title |
| `library-snapshot` | `LibrarySnapshotOutputBody`: plex-library-guard's searchable per-file inventory (summary, filter box, at most 300 rows painted). This format is exempt from the 512 KB payload cap (`outputPayloadMax(format)` in `src/api/server.ts`) because the full inventory is the point |

To add a format, add its renderer here once. The file also owns `parseFrontmatter` and the
frontmatter value helpers `isFmEmpty` / `renderFmValue` (an empty value gets `.md-fm-null`, a JSON
array is joined with commas).

## The run page

### Inputs & Outputs (`StageIoPanel`, in `StageIoLists.tsx`)

The only I/O panel, the same for every workflow. It renders what the server sends and infers
nothing.

- A tab per stage plus "Overall".
- Each side of a stage has artifact cards (what the stage was handed or committed: description,
  summary, size, whether it was carried forward or written again unchanged, whether it passed its
  check or could not be resolved, the items it said it `used`, "View file", and a paged
  "Browse N items") and item rows with a server-built title, explicit fields and a preview.
- Inputs and outputs are two independent lists, never paired one to one, so a stage that fans out
  or fans in shows every row.
- Data: `GET /api/workflow-runs/:id/stage-io` (built by `stageIo` in `src/engine/reporting.ts`).
  An artifact's items come from `GET /api/workflow-runs/:id/artifact-items`. Previews are fetched
  by recorded path through `GET /api/output-file`.
- Rows are attributed to the stage attempt that wrote them. Only items a run changed are listed;
  unchanged re-records are counted. An old run shows what it recorded, not today's ledger.
- A stage shows fields by declaring `describeItem(detail, key)` on its job, and its artifact's
  items through the artifact type's `items(value)`.
- Always paged: the endpoint takes `limit` (default 100, max 500) and per-side `inputsOffset` /
  `outputsOffset` and returns per-side totals. The panel keeps page one on the 5 second poll and
  appends further pages through an in-list `LoadMoreSentinel`. A 27,000-item plex-rename run once
  shipped both full lists in one response and froze the tab.
- A run recorded before the 2026-11 ports migration has no artifacts. The server maps its ledger
  rows into the same shape (`legacyStageIo` / `legacyRow` in `reporting.ts`), so the panel has one
  code path.

### Timeline (`RunTimeline`)

One row per stage, one bar per attempt, on a shared time axis. The pale part of a bar is the time
between the stage becoming ready and its process starting (waiting for a slot, checking inputs).
The solid part is the attempt, coloured by how it ended, linking to that attempt's logs. It reads
only the `queued_at_ms` / `started_at_ms` / `finished_at_ms` / `gate_ms` the engine records, and
draws nothing for a run with fewer than two timed rows.

### Gate pages

- For a run: `app/workflow-runs/[id]/gates/[producer]/[key]/page.tsx`, from
  `GET /api/workflow-runs/:id/gates/:producer/:key`. It explains one boundary to someone who does
  not know the internals: what was produced, what the gate checks, what was consumed, and the
  artifact's declared `shape` beside the per-expectation result. It shows what the engine recorded
  during that run (the producer's own check at commit, and whether the consumer's input resolved).
  Nothing is checked again against today's files, so an old run's page stays true, and a boundary
  the run never reached says "not checked in this run". One panel when both sides agree, two when
  the input could not be resolved.
- For a workflow: `app/workflows/[name]/gates/[producer]/[key]/page.tsx`, from
  `GET /api/workflows/:name/gates/:producer/:key`. It describes the gate with no run: the artifact
  key, its description, producer, consumer and declared shape. It reads no files.

The structure-only graph on `/workflows/[name]` has the same padlocks with no state.

## The workflow page

- Run buttons (list and detail) disable and show "Running…" while `last_run.status === 'running'`.
  A limitable workflow shows a number box beside Run now.
- Editable rows: Schedule and Max concurrency (input plus Save; an Unlimited checkbox stores `0`
  and the read view shows "Unlimited"), Notifications and Enabled (click to toggle, no Save).
- A "Waits for" row lists the workflow's `after`.
- Danger zone: "Clear output data", disabled while a run is active, confirmed through the native
  dialog, with a green success line or a red error after the call. The ledger and the output
  files are archived, not deleted (`src/api/CLAUDE.md`), and the success line says where.
- A failed, partial or cancelled run's page has "Resume from here" (not for a `repeatUntilStable`
  workflow).

## Other pages

- `/admin` (`app/admin/page.tsx`) is the single admin page. "Delete all workflow output" has two
  buttons: the plain one skips certified workflows, "including certified" posts `{ force: true }`.
  Neither ever resets a workflow with an active run. "Cached responses" lists the per-service
  response cache with "Clear all cached responses". The two actions are separate API calls and
  neither touches the other's data.
- `/jobs/[name]` is a read-only member view: status, run history, logs. A job has no run button,
  no toggle and no schedule.
- The overview's Stuck tile and "Manage all…" open `StuckPopover`. Ignored items appear only on
  the overview's Ignored tile, never on a workflow or job page.
- The Integrations page lists services with editable limits and a click-to-expand list of the
  jobs that used each one, grouped by workflow.
