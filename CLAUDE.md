# CLAUDE.md — architecture summary and conventions

This file is what a fresh session reads to restore context cheaply. Keep it current. Trust it instead of re-reading source to remember how something works.

## Session discipline (from the brief — non-negotiable)

1. **Build exactly one phase per session, then stop.** End by writing `docs/spec/handoff.md` and nothing else.
2. **Never read the whole repository.** At the start of a session, read only: this file, `docs/spec/acceptance-checklist.md`, `docs/spec/handoff.md`, and the one or two spec documents relevant to the phase you're on. Then open only the files you're actually changing.
3. **Don't re-derive what's already decided.** The architecture summary, data-layering rule, schema shape, and conventions live here.
4. **End every session with `docs/spec/handoff.md`** — 15 lines max.
5. **Don't dump test output into context.** Use `npx vitest run --reporter=dot` and report failures only.
6. **One phase per branch**, merged to `main` when signed off. Netlify deploy previews per branch. (Exception: Phase 0 pushed to `main` directly — the repo was empty and Netlify needed content to import.)

## The trip in one paragraph

Four players (Jon Aronson, Kyle Siegel, Adam Hersh, Chris Denove) play four rounds at Streamsong Resort, one per day Feb 4–7 2027, per the booked tee sheet: Red (Thu 1:10 PM), Black (Fri 10:33 AM), Blue (Sat 10:35 AM), Bone Valley (Sun 8:28 AM) — Black/Blue are swapped vs the brief (`decisions.md`). Net Stableford scoring, cumulative across all counting rounds. Money: a buy-in funds 1st overall, 2nd overall and a per-round winner; closest to pin is tracked but pays nothing (see Money path below). App is used one-handed in a cart in Florida sun, and must work fully offline.

## Architecture in one paragraph

Vite + React + TypeScript + Tailwind SPA, deployed to Netlify from `main`. Backend is Supabase (Postgres + Realtime + RLS + Edge Functions + Storage). Local store is Dexie (with `dexie-react-hooks`). Network layer is TanStack Query. Scoring is a pure TS module in `src/lib/scoring/` — no React, no network imports — so it works identically offline. The service worker is `vite-plugin-pwa` with Workbox, `registerType: 'prompt'` (never `skipWaiting` + `clientsClaim`).

## Data-layering rule (memorize this)

> **TanStack Query owns network fetch and writes results into Dexie. Components read only from Dexie via `useLiveQuery`, never from TanStack's cache directly. Scoring and CTP mutations go through the outbox and nothing else.**

Corollary: if a component would need to `useQuery` to render, that's a bug. Query in a hook, hydrate Dexie, render from Dexie.

## Offline capability boundary

- **Offline-capable, through the outbox:** score entry, picked-up flags, CTP results, day-of `round_players` tee/handicap changes.
- **Online-only, direct RPC:** everything else in `/admin` — players, indexes, tees, scorecards, settings, rounds, itinerary, lodging, purse config, round finalization. Admin screens detect offline and say so plainly.

## Schema shape (canonical detail in `docs/spec/schema.md`)

Core tables: `players`, `courses`, `tees`, `holes`, `hole_yardages`, `rounds`, `round_players`, `scores`, `ctp_results`, `round_money`, `itinerary_items`, `lodging`, `lodging_assignments`, `sessions`, `pin_attempts`, `settings`.

Rules that are easy to forget:
- **Stroke index is stored once per course**, not per tee (`holes.stroke_index`). Decided; not open for relitigation.
- **Store gross scores only; derive everything else.** No points, net, or derived money in tables. Exception: `round_money` snapshots dollar figures at round finalization.
- **`scores` unique key:** `(round_id, player_id, hole_number)`. Whole-tuple replacement — the RPC replaces both `gross_strokes` and `picked_up` together, or neither. **No `COALESCE`-style partial merges.**
- **`ctp_results` unique key:** `(round_id, hole_number)`. `player_id` nullable (no winner yet, or carry).
- **`round_players` unique key:** `(round_id, player_id)`. Editable mid-round; changing the tee recomputes course/playing handicap, cap, and stroke allocation, then re-derives all points from stored gross scores.
- **Bone Valley placeholder columns:** `courses.data_is_placeholder`, `holes.par`/`stroke_index` nullable, `tees.rating`/`slope` nullable, `hole_yardages.yardage` nullable. Only `rpc_validate_and_publish_course` may flip the flag from the app. **Bone Valley's real card is seeded and published since 2026-09-09** (`20260909120000_seed_bone_valley_card.sql`); the placeholder machinery stays for any new course and is exercised in tests by re-opening Bone Valley inside the transaction.
- **Realtime is enabled on** `scores`, `ctp_results`, `rounds`, `settings`, `players`, `round_players`. Others are not published because nothing derived from them needs to reach four phones live.
- **Two client timestamps on `scores` and `ctp_results`:** `client_updated_at_raw` (as sent) and `client_updated_at_effective` (`least(raw, now() + interval '5 min')`, computed server-side). **The comparator uses `_effective`.** `_raw` exists for diagnostics.

## The four comparator sites (memorize)

Row-level last-write-wins ordered by tuple `(client_updated_at_effective, client_id)`. Written **once** in `src/lib/sync/comparator.ts`. Applied identically in all four places — this is where every subtle sync bug hides:

1. **The SQL guard** inside the upsert RPC. Only overwrite when the incoming tuple wins. Returns `{ applied: bool, row }` so the client can tell "rejected as stale" from "error."
2. **The Realtime handler.** A remote event may only overwrite a local row when it wins the comparator. Never a blind `put`.
3. **Hydration and refetch.** On reconnect, **flush the outbox before refetching**. Route the refetch's results through the comparator so a routine refetch never wipes unsynced local entry.
4. **The pending-write shield.** Index outbox entries by `(round_id, player_id, hole_number)`; a remote event never overwrites a row that has a pending outbox entry unless it wins the comparator outright.

The self-echo rule: your own Realtime echo clears the "unsynced" marker **only when the echoed `client_updated_at_effective` >= the newest pending timestamp for that key**. Compare timestamps, not just `client_id`.

## Auth model in one paragraph

**Amended 2026-08-17 (Kyle): score entry has NO PIN.** `rpc_upsert_scores` and
`rpc_upsert_ctp` take no session token and are open to `anon`; the Enter screen has an
explicit per-hole **Save** button instead of a lock. `rpc_upsert_round_player` (it rewrites
handicaps) and every admin RPC still require a session. The line is the brief's own
offline/online split. See `docs/spec/decisions.md` §"PIN removed from score entry"; the
brief carries a marked amendment. Everything below describes the PIN as it now applies to
`/admin`.

Reads are public. Admin writes require a 4-digit PIN session (Kyle's call, 2026-08-18 — the brief said 6; `decisions.md` §"PIN length is 4, not 6"). `PIN_LENGTH` in `PinGate.tsx` is the one client constant; the Edge Function checks a `\d{4,8}` range and lets the stored hash decide. PIN verification happens in an **Edge Function** (real client IP for throttling), not an RPC. On success, the client receives a 128-bit opaque session token; the server stores only its hash. All writes go through `SECURITY DEFINER` RPCs that validate the token against `sessions`. Every `SECURITY DEFINER` function pins `SET search_path = ''` and fully schema-qualifies references. `CREATE FUNCTION`'s implicit `EXECUTE TO PUBLIC` is revoked, then re-granted to `anon` only on intended RPCs. Do **not** call `supabase.realtime.setAuth(token)` — the token is opaque, not a JWT; the Realtime connection stays on the anon key. Local offline PIN verification uses a stored bcrypt hash — accepted tradeoff for a four-person golf trip.

## Scoring in one paragraph

Net Stableford. Points table stored in `settings` (retroactive). **Handicap index is read LIVE from the player** (Kyle 2026-08-22 — "simplify players and rounds"): `buildRoundDetail` pass 1 uses `players.handicap_index`, not `round_players.index_used`, so editing an index on the Players tab moves every round's points at once, final rounds included (the Rules page says so). `round_players` still snapshots `index_used`/`allowance_used`/`cap_used` for the server's own strokes calc and as a fallback, but the client no longer scores off it. No re-snapshot step; the per-round index field, allowance/cap knobs, manual override and status picker were removed from the Rounds editor — it is now just a tee dropdown per player. Finalized-round *money* stays frozen (`round_money`). Course Handicap = `Index × (Slope / 113) + (Course Rating − Par)`, carried unrounded; Playing Handicap = round(Course Handicap × allowance%); Final Strokes = min(Playing Handicap, cap). Cap default 18 — applied last, after allowance and after rounding. Rounding is half-away-from-zero (not JS's `Math.round`). **Play off the low handicap (Kyle 2026-08-22, amends the brief):** after each player's own strokes are computed, the round field's *lowest* playing handicap is subtracted from everyone — the low player is scratch, the rest get only the difference (`max(0, own − fieldLow)`), computed per round over playing players only. Applied once in `buildRoundDetail`; `buildChampionships` reads its points from there. See `decisions.md §"Play off the low handicap"`. Stroke allocation is then by course-level stroke index, wrapping above 18 (guarded to terminate). DNP players score 0, don't set the low, and are excluded from that round's holes-won and shortened-round cutoff computation.

## Conventions

- **Language in the UI is plain.** No "Shareholder Standings" or "Accounts Payable." Standings, Rounds, Scorecard, Players, Money, Rules, Itinerary. Visual treatment carries the annual-report idea; copy does not wink at it.
- **Light mode only ("Fairway Linen").** Cream ground, ink text, deep-brass accents; single theme, high contrast for direct sun (Kyle 2026-08-24, reverses the brief's dark-only — see `decisions.md §"Fairway Linen"`). Tabular numerals wherever numbers appear. Tokens live in `src/index.css`; on a light ground the accent must read as text, so `--gold`/`--gold-bright` are both deep brasses (≥4.5:1 on cream) and emphasis comes from weight, not a brighter hue.
- **Minimum 44px tap targets.** No hover-dependent interactions. `font-size: 16px` on inputs to prevent iOS zoom-on-focus.
- **Viewport:** standard `width=device-width, initial-scale=1`. No `user-scalable=no`.
- **Timezones:** always render tee times and itinerary in `America/New_York`. Never device locale.
- **Migrations:** idempotent, hard-coded stable UUIDs in seed files (`INSERT ... ON CONFLICT DO NOTHING`). Never a fresh `gen_random_uuid()` at seed time — cached rows on phones would orphan.
- **Tests:** `npx vitest run --reporter=dot` for anything invoked in a session. Never watch mode.

## Files worth knowing about

- `docs/spec/brief.md` — verbatim brief. Source of truth. Changes go here first.
- `docs/spec/decisions.md` — every decision made outside the brief, with rationale.
- `docs/spec/phase-plan.md` — the nine phases, one section each.
- `docs/spec/schema.md` — full schema, RLS policies, RPC signatures.
- `docs/spec/acceptance-checklist.md` — per-phase evidence, updated at end of every phase.
- `docs/spec/handoff.md` — 15-line session-end note. Overwritten every session.

## Read path (Phase 4) — the shape to reuse

The read pipeline is live and enforces the data-layering rule: `src/lib/supabase.ts` (anon
client, env vars) → `src/lib/data/hydrate.ts` (`useHydrate` — TanStack Query fetches every
public table, `bulkPut` into Dexie) → `src/lib/db.ts` (Dexie read mirror) → pure assembly in
`src/lib/data/compute.ts` (rows in, view models out, all scoring via `@/lib/scoring`) →
`src/lib/data/selectors.ts` (`useLiveQuery` hooks) → screens. **Screens import only from
`selectors.ts`** — never Dexie, Supabase, or the scoring engine directly. `QueryProvider`
wraps the router in `main.tsx`; `HydrationGate` runs the hydrate in the shell. Fake demo
scores: `scripts/gen-phase4-seed.ts` → `supabase/migrations/*_seed_phase4_fake_scores.sql`.
Env: copy `.env.example` → `.env.local` (local anon key from `supabase start`).

## Write path (Phase 5A) — the shape to reuse

`src/components/PinGate.tsx` → `src/lib/auth/session.ts` (unlock via the `pin-verify` Edge
Function, token in the Dexie `session` table, expiry Feb 8 2027) → `src/lib/data/mutations.ts`
(500 ms debounce keyed by `(round, player, hole)`, batch RPC, **server's returned rows written
back into Dexie** so the screen re-renders through the same `useLiveQuery`). Optimistic edits
are `EnterDraft`s overlaid **inside `compute.ts`**, never patched over rendered numbers, so
points/thru/standing still derive through the scoring engine. Screens still import only from
`selectors.ts`.

Things that will bite if forgotten:
- **Dexie's `scores` table is keyed by `[round_id+player_id+hole_number]`**, not the server
  `id` — mirroring the Postgres unique key. Keyed by `id`, a regenerated id left two rows for
  one cell and the wrong one won.
- **`rpc_create_session` and the two PIN-throttle functions are granted to `service_role`
  only.** Only the Edge Function may call them. Everything else client-callable is `anon`.
- In SQL, `COALESCE`/`LEAST`/`GREATEST`/`EXTRACT` are constructs, not schema-qualifiable
  functions — they stay bare under `SET search_path = ''`.
- Per-cell parsing lives **inside** the per-cell exception block, or one malformed uuid
  aborts the whole batch.
- The Phase 4 seed's client timestamps are January 2026 on purpose: dated on the trip they
  would out-rank every real entry made before February 2027 and it would be rejected as stale.
- Phase 5 is **online only**. No outbox, no local PIN hash, no Realtime — all Phase 6.
- **Nothing auto-saves.** Edits live in per-hole drafts (`DraftsByHole` in `Enter.tsx`) that
  survive paging between holes, and reach the server only on Save. On a failed save the
  drafts stay put, so a bad connection costs a second tap, never a hole.
- **Drafts are persisted in Dexie (v7 `enter_drafts`, keyed `[round_id+hole_number]`)**
  (2026-09-05). iOS evicts backgrounded PWAs freely and Save is gated on the whole group, so
  React-state-only drafts were the likeliest thing on the phone to vanish. `Enter.tsx` still
  owns the value in refs (two taps in one frame) and writes through via
  `src/lib/data/drafts.ts` after every tap; a row is deleted when the hole has nothing unsaved
  left, which is what Save does. Drafts are per round and reload when the round changes —
  the picker no longer wipes them. Scores and the CTP pick share one row (`ctp_touched`
  distinguishes an explicit "no winner" from untouched).
- **Enter opens on the group's current hole**, not hole 1: `EnterVM.firstOpenHole` is the
  first hole on which some *playing* player has no stored cell (18 once complete, 1 with no
  round_players). Computed from stored rows only, never drafts. `hole` state is `null` until
  resolved, and the resolving effect is gated on the VM belonging to the selected round —
  before the round default settles, `useEnterHole` builds round 1 as a placeholder, and a
  finished round 1 would otherwise hand the live round its 18th hole. **A successful Save
  advances to the next hole** (Kyle, 2026-09-05); `justSaved` stays on the hole left so paging
  back reads "Saved". Hole 18 stays put. Tests: `enter.test.ts`,
  `drafts.test.ts`. Full `vitest run` → **161**.
- **A hole can't be saved until every *playing* player has a score on it** (Kyle,
  2026-08-21 feedback). Save is gated on `allEntered` in `Enter.tsx` — computed from
  `vm.players` (drafts already overlaid), a gross or a pick-up counts, DNP players are
  excluded, so the required count is `playing.length` (3 when someone sat out), not a
  hardcoded 4. Editing one cell of an already-complete hole still saves.
- **Phase 5 was split**: 5A is auth + write path + Enter; 5B is the admin RPCs and editors.

## Admin path (Phase 5B) — the shape to reuse

`/admin` is `src/routes/Admin.tsx`: `PinGate` when locked, a plain online-only banner when
offline (`useOnlineStatus`), then four tabs — Rounds / Players / Courses / Settings — in
`src/components/admin/`, plus an Export panel. Reads come from `useAdmin()` in
`selectors.ts` → `buildAdmin()` in `compute.ts`, same rule as every other screen. Writes go
through `src/lib/data/admin.ts`, which attaches the session token, maps failures into three
genuinely different kinds (`locked` / `offline` / `refused`), and then **invalidates the
`['hydrate']` query** rather than patching Dexie by hand — several tables move at once, so
the one existing network→Dexie path refills them. `queryClient` lives in its own module
(`src/lib/data/queryClient.ts`) so the non-React write path can reach it.

RPCs are `supabase/migrations/20260819090000_admin_rpcs.sql`; every one is session-gated,
asserted individually in `supabase/tests/admin_path.sql` and demonstrated over PostgREST by
`scripts/verify-admin-path.sh` (which mutates the DB — `supabase db reset` afterwards).

Things that will bite if forgotten:
- **`data_is_placeholder = false` means "validated," not "nobody objected."** New courses
  are created placeholder; **editing any hole sets the flag back to true** and stops scoring
  until Validate & publish is re-run. Only `rpc_validate_and_publish_course` clears it.
- **Publishing also requires a rating and slope on every tee** — not one of the brief's four
  checks, but `fn_compute_handicap` falls back to slope 113 on null and every allocation
  would be quietly wrong. `courseCardIssues()` mirrors it client-side.
- **`fn_allocate_even_cents` / `fn_allocate_proportional_cents` mirror `money.ts`
  line-for-line**, remainder placement included. Change one, change both, and assert the
  same case in both languages.
- **`round_money.championship_share_cents` is this round's share of the championship pot**,
  not the whole pot — the four rows are additive.
- **Admin `round_players` writes stamp the comparator columns** with sentinel client_id
  `ffffffff-…-ffffffffffff`. Null would make a deliberate admin write lose to a stale cart write.
- `rpc_upsert_settings` is a **whitelist** with a per-key shape check. Use
  `jsonb_typeof(x) IS DISTINCT FROM 'number'` — a plain `<>` lets a MISSING key through.
- PostgREST answers `28000` with **403**, not 401 (`42501` is the 401).
- Phase 5B is still online-only. No outbox, no Realtime — Phase 6.
- Itinerary / lodging RPCs exist but their editors are Phase 8; the purse figures feed
  Phase 7's Money page.

## Offline path (Phase 6a) — the shape to reuse

`src/lib/sync/` holds the whole sync engine and nothing else imports its internals:

- `comparator.ts` — **the** tuple ordering, and the only place it is written. Parses
  timestamps to (epoch seconds, **microseconds**) because Postgres orders on microseconds
  and `Date.parse` truncates to milliseconds; compares `client_id` lowercased, which equals
  Postgres's uuid byte order.
- `clock.ts` — `nextStamp()` = `max(Date.now(), lastIssued + 1)`, persisted in Dexie's
  `sync_meta`. Never use `Date.now()` for a write stamp.
- `outbox.ts` — enqueue (local row + queue entry in **one** transaction), coalesce
  latest-per-key, batch by kind (36 cells/call, 4 calls in flight), settle, dead-letter,
  `clearEchoed()`. `setTransport()` is the test seam.
- `merge.ts` — comparator site 3, called by `hydrate.ts` after it flushes.
- `realtime.ts` — comparator site 2. `applyScoreEvent` / `applyCtpEvent` are exported so
  the tests can drive them without a socket.
- `reachability.ts` — HEAD probe, 3 s timeout; two consecutive flush failures trip Offline.
- `engine.ts` — the flush triggers and `useSyncSnapshot()`. Started once, from `Layout`.

Things that will bite if forgotten:
- **A failed-to-reach flush costs no attempts.** `OfflineError` stops the pass and
  penalises nothing; only `TransportError` and server refusals count. Otherwise a long
  dead zone dead-letters a whole round no server ever refused.
- **`'stale'` is success, not failure.** The server's winner comes back in the same
  response; the loser adopts it and the entry leaves the queue.
- **Terminal refusals dead-letter on the first answer**, retryables after 8 attempts.
  Nothing is ever deleted — `dead_letter` keeps payload, stamps, attempts and last error.
- **An acknowledged row overwrites our optimistic row unconditionally** (same `client_id`
  + same `raw`) — that is where the server's 5-minute clamp is adopted. Anything else goes
  through the comparator.
- **Dexie v5** adds `ctp_results` (keyed `[round_id+hole_number]`), `outbox` (`++seq`),
  `dead_letter`, `sync_meta`. The hydrate `bulkPut`s only the uncontended tables; `scores`
  and `ctp_results` go through `mergeStampedRows`.
- **Save now always succeeds.** `saveCells()` returns false only if Dexie itself refused.
  Enter clears its drafts on a queue, not on a server round-trip.
- Tests: `npm run test:sync` (`fake-indexeddb`, a `FakeServer` in `src/test/`). The
  SQL guard's own correctness is pgTAP's job — `comparator.test.ts` re-runs
  `write_path.sql`'s exact verdict cases in TypeScript so the two languages are visibly
  the same cases.
- Phase 6a is **not** the whole of Phase 6: no service worker, no PWA install, no offline
  PIN, no Diagnostics screen, no CSV export. Those are 6b.

## Offline path (Phase 6b) — the shape to reuse

The rest of Phase 6: the PWA, the offline PIN, the day-of tee change, Diagnostics, CSV.

- **Service worker:** `vite-plugin-pwa` v1 in `vite.config.ts`, `registerType: 'prompt'`,
  `injectRegister: false`. Registration + the update prompt are React (`useRegisterSW` in
  `src/components/PwaUpdatePrompt.tsx`, mounted in `Layout`); the prompt renders `null` while
  `useSyncSnapshot().pending > 0`, so a reload never interrupts a flush. `globPatterns` and
  `maximumFileSizeToCacheInBytes` (4 MiB) are explicit; the build precaches the shell, JS/CSS,
  both fonts, the icons and the responsive hero (AVIF/WebP at 640/1080/1600 + the JPG fallback,
  ~1.6 MiB total — `glob` includes `avif,webp`). The hero is a `<picture>` in `Home.tsx`, not a
  CSS background; regenerate variants after replacing `public/assets/hero.jpg` with
  `npm i --no-save sharp && node scripts/gen-hero-images.mjs`. **`sharp` is deliberately NOT a
  dependency** — it broke Netlify's `npm ci` (install-deps stage); the variants are committed so
  the build never needs it. Icons live in `public/` (`icon.svg` +
  `sips`-rasterised PNGs); `index.html` carries the apple-touch/favicon links, the manifest link
  is injected. **Install/update needs a real HTTPS origin — pre-trip manual check.**
- **`navigator.storage.persist()`** — `src/lib/storage.ts` `requestPersistentStorage()`, called
  after any unlock and once on cold-start if a session exists (`ensurePersistedIfUnlocked` in
  `Layout`). Best-effort, guarded, never throws.
- **Offline PIN** — `pin-verify` returns `pin_bcrypt_hash` (bcrypt cost 10, env
  `APP_PIN_BCRYPT_HASH`) on a successful unlock; `session.ts` caches it in `sync_meta` and
  `unlockOffline()` verifies against it with `bcryptjs`. An offline session has `offline: true`
  and an **empty token**, so `readToken()` returns null and token-gated writes wait for an online
  unlock. `PinGate` falls back to the local check only on `UnlockError.networkFailed`. The cached
  hash survives `lock()`.
- **`round_player` = the third outbox kind.** `enqueueRoundPlayer` computes the optimistic row
  with `computeHandicap` (so strokes are right offline), key `rp|round|player`. The Rounds
  editor's "Save tees & handicaps" always queues (`saveRoundPlayersQueued`), enabled offline;
  the flush attaches `readToken()` and **defers** (no attempt, no error) when there is none.
  `round_player` now flows through all four comparator sites — merge (`merge.ts`), a dedicated
  `applyRoundPlayerEvent` (`realtime.ts`), and the shield/write-back (`outbox.ts`); it is no
  longer in the hydrate `bulkPut` or the realtime invalidate loop.
- **Diagnostics** — `/diagnostics` (`src/routes/Diagnostics.tsx`, linked from `/admin`).
  PIN-gated, **not** connection-gated. Shows client_id, session, reachability, last sync, the
  outbox and dead-letter (Retry / Export-JSON per item, "Copy state as JSON" — token redacted).
- **CSV export** — `src/lib/data/csv.ts` `scoresToCsv()`, wired into the admin Export panel
  beside JSON; both copy to clipboard.

Things that will bite if forgotten:
- **An offline unlock cannot mint a server token.** A tee change queued on an offline-only
  session is kept and syncs after the next *online* unlock — do not expect it to flush offline.
- **`mergeStampedRows` now takes `round_players`** (optional). `hydrate.ts` no longer bulkPuts
  that table; a routine refetch must not overwrite an unsynced tee change.
- **The editor uses `saveRoundPlayersQueued`, not `saveRoundPlayers`.** The latter (online admin
  RPC, sentinel client_id) is retained for `admin_path.sql` and as a hard reset, but is unused by
  the UI; the queued path preserves `manual_override`, the admin one cleared it.
- Tests: `npm run test:sync` now 46 (adds `roundplayer.test.ts`); plus `session.test.ts` and
  `csv.test.ts`. Full `vitest run` → 122. `supabase test db` unchanged (no migration changed —
  only the Edge Function, which pgTAP doesn't cover; its contract is checked by
  `verify-write-path.sh` and a live curl).

## Money path (Phase 7) — the shape to reuse

The money ledger, assembled the same way every other screen is: Dexie rows → pure compute →
`useLiveQuery`.

**Model revised 2026-08-23 (Kyle — the trip's real money sheet), see `decisions.md §"Money
model: buy-in funds 1st/2nd + round winners, no CTP money"`:** a buy-in per man funds three
payouts — **1st overall, 2nd overall, and a per-round winner**. There is **no closest-to-pin
money in the app** (CTP is still entered on the round screen, it just pays $0 here). The old
40/30/30 championship/round/CTP weighted split is gone. **CTP is paid outside the app (Kyle
2026-10-11); the app still awards $0.** Copy must never say CTP "pays nothing" or is "bragging
rights": say it's paid separately, outside the app / this ledger. `buildMoney` stays $0 for CTP.

- **`src/lib/data/money.ts` `buildMoney(dbData) → MoneyVM`** is the whole ledger, pure and
  offline-identical. It reads `settings.purse_amounts` = `{ buy_in_per_player_cents,
  champ_first_cents, champ_second_cents, round_winner_cents }`, resolves 1st/2nd off
  `buildStandings` and each round's winner off `resolveRoundWinner`, and awards. Everything is
  **integer cents**; round only at display (`formatMoney`/`formatMoneySigned`). `computePurse`
  and the weighted `PurseConfig` in `@/lib/scoring` are now **unused by the app** (kept, still
  unit-tested); `buildMoney` uses `allocateEvenCents`/`settle`/`compareCountback` directly.
- **Ties pool the tied positions' purses and split evenly** (`resolveChampionPlaces`): two tied
  for 1st split (1st+2nd); a tie for 2nd splits 2nd; the remainder cent → higher standing
  (`orderByStanding`). Round-winner ties split via the round countback then even split.
- **Reconciliation is now a real check, not just a status.** `balanced` = `awarded + pending ===
  buy-in × players`; because the awards are fixed amounts (not fractions of the pot), a
  misconfigured amount or an abandoned round genuinely won't reconcile and the page flags it.
  Settlement runs only when settleable **and** balanced **and** nothing pending.
- **Derive live; never read `round_money` on the client.** `rpc_finalize_round` still freezes a
  mirror, but under the new model it freezes **`round_purse_cents = round_winner_cents`** and
  **0** for championship_share and ctp (championship is trip-level; CTP pays nothing). The table
  shape is unchanged. Migration: `20260823120000_money_model_revision.sql`.
- **CTP entry now lives in the Enter flow (`src/routes/Enter.tsx`), not on `/rounds/:n`**
  (2026-08-30, `recap-mockup` branch — Kyle, "score it with everything else"). On a par-3
  hole an inline "Closest to pin" picker appears below the player rows; the *same* hole Save
  records scores and the CTP winner together (`saveCtp` folded into `saveHole`, dirty state
  is `holeIsDirty || ctpIsDirty`). `EnterHoleVM` gained `ctpEligible` (par 3 within
  `holesCounted`) and `ctpWinnerId`. Still records through the outbox; still $0. The
  standalone `CtpEntry.tsx` component and the `useRoundCtp` selector are **deleted** —
  `/rounds/:n` only *reports* CTP now, via the RoundRecap's "Closest to Pin" fact.
- **Recap Share sends an image, not text** (Kyle 2026-09-05), **during the round as well as
  after it** (Kyle 2026-09-06 — the button is no longer gated on `!vm.live`). `src/lib/share/recapImage.ts`
  rasterises the `.recap-card` section with `modern-screenshot` (DOM → SVG foreignObject →
  canvas; self-hosted fonts get embedded) at 2× and shares it as a PNG `File` via
  `navigator.share({ files })`. The footer carries `data-share-exclude` so the buttons stay
  out of the picture. **The PNG is pre-rendered in an effect** after `document.fonts.ready`:
  iOS only honours `navigator.share` inside a user gesture, and rasterising on the tap could
  outlast it. **On a live card the pre-render is debounced 1.2 s** — the VM re-derives on every
  saved hole. Live files are named `…-thru{N}.png` and titled "Course — thru N" so mid-round
  shares don't collide in Photos. A card with `offsetWidth < 200` is refused (a hidden tab
  rasterises to a 2px ribbon) — in the desktop preview that guard fires whenever the pane is
  hidden/narrow and the tap silently does nothing; use the mobile preset when testing. Text
  summary is only the fallback where `canShare({ files })` is false. The share sheet itself
  can't be exercised in the desktop preview (`navigator.share` undefined); verified on Kyle's
  iPhone 2026-09-05 (Messages, first tap).
- **Money page: `src/routes/Money.tsx`** — total purse + 1st/2nd/round-winner breakdown, buy-in
  reconciliation, per-round winner cards (no CTP section), per-player ledger, settlement.
- **Settings: `SettingsEditor.tsx` "Money" card** — four dollar fields (buy-in, round winner,
  1st, 2nd), defaulting to $200/$75/$350/$150 (Kyle 2026-12-14: $50 a man more goes to a trophy, collected outside the app like CTP). `purse_mode`/`purse_weights`/`ctp_carry_mode` are
  legacy settings the money model no longer reads (still valid in `rpc_upsert_settings`).

Things that will bite if forgotten:
- **Standings ties share a position** (competition ranking), which is exactly what the
  pooled-position payout relies on — three tied for 1st still share only the two paid places.
- **`purse_amounts` needs no manual fixing** (verified on the hosted DB 2026-09-07). The seed in
  `20260812100400_seed_core.sql` already carries the new shape, and
  `20260823120000_money_model_revision.sql` ends with an `update ... where value ? 'fixed_cents'`
  that rewrites an old-shape row in place — a no-op on a row that is already new-shape, which is
  why the hosted row keeps its original `updated_at`. An **earlier version of this note claimed
  the hosted DB might still hold `fixed_cents` and that someone had to hit Save in Settings; that
  was wrong** — don't reintroduce it. `buildMoney` still falls back to 0 per field, and a config
  that doesn't add up is caught by `reconciliation.balanced` and flagged on the Money page rather
  than settled.
- The `fixed_cents` reads left in `20260819090000_admin_rpcs.sql` (~line 872) are **dead**: that
  migration's `rpc_finalize_round` is superseded by the money-model revision, which reads
  `round_winner_cents`. Don't take them as evidence the old shape is still live.
- Tests: `money.test.ts` (6) covers payouts+reconciliation, tie pooling, pending, abandoned, the
  reconciliation tripwire, and empty config. Full `vitest run` → **130**. `supabase test db` →
  **232** (finalize freeze + admin_path asserts updated; `plan(106)` unchanged).

## Info + admin editors (Phase 8) — the shape to reuse

The four Info sub-pages and their admin editors, assembled the same way everything else is:
Dexie rows → pure compute → `useLiveQuery`. Three new tables joined the read model.

- **Dexie v6** adds `itinerary_items`, `lodging`, `lodging_assignments` — **plain reference
  tables**: online-only admin writes (the offline boundary keeps itinerary/lodging online), so
  no comparator columns, no outbox, no merge. `hydrate.ts` fetches and `bulkPut`s them like the
  other uncontended tables; `useDbData` reads them. `Db`'s three new fields are **optional** so
  the scoring-only test fixtures still satisfy the type — build functions read `?? []`.
- **Compute** (`compute.ts`): `buildItinerary(db, todayET?)` (grouped by day, current-day flag,
  `todayET` injectable for tests), `buildLodging`, `buildCoursesIndex`, `buildCourseDetail`,
  `buildPlayerCourseHandicaps` (playing handicap per round, **live from the current index**, not
  a snapshot). `buildAdmin` gained `itinerary` (raw rows) + `lodging` (rows + assignments).
- **Selectors**: `useItinerary`, `useLodging`, `useCoursesIndex`, `useCourseDetail`;
  `PlayerCardVM` gained `courseHandicaps`.
- **Public pages** (`src/routes/info/`): `Itinerary.tsx` (timeline), `Courses.tsx` (index) +
  `CourseDetail.tsx` (`/info/courses/:courseId` scorecard), `Players.tsx` (per-course handicap
  strip added), `Rules.tsx` (money section rewritten to the buy-in model, reads live amounts).
- **Admin editors** (`src/components/admin/`): `ItineraryEditor.tsx`, `LodgingEditor.tsx`, and a
  tee-time field added to `RoundsEditor.tsx`. Writes in `admin.ts`: `saveItinerary` (batch),
  `saveLodging`, `saveLodgingAssignment`, `saveRound` (tee time) — all through the existing
  session-gated `call()` + `['hydrate']` invalidate. Two new admin tabs.
- **Time helpers** (`format.ts`): `formatDayLong`, `etDateString`, `etTimeInputValue`,
  `composeEtTimestamp` — all pinned to `America/New_York` / −05:00 (the trip is entirely EST).

Things that will bite if forgotten:
- **No delete path this phase** (Kyle, 2026-08-24 — small fixed data set). Editors are add/edit
  only; the RPCs never had a delete. See `decisions.md §"No delete for the Info editors"`.
- **New-row pattern**: existing rows render from props (keyed by id, own edit state); an added
  row is a local draft that **removes itself on save success** (`useAdminAction` gained an
  optional `onSuccess`) so the server row re-appears via hydrate without a duplicate. A new
  lodging must be saved before its rooms — the assignment RPC needs `lodging_id`.
- **The three RPCs already existed + gated** in `20260819090000_admin_rpcs.sql`; Phase 8 added
  only the client bindings. **No migration changed** — `supabase test db` still 232.
- Course handicap on the Players page is the player's **own** handicap (post cap/override), NOT
  the play-off-the-low relative figure the scorecard uses.
- Tests: `info.test.ts` (10). Full `vitest run` → **140**. `tsc -b` + `npm run build` clean.

## Error boundary (2026-09-05) — the shape to reuse

A render crash used to be a white screen with no way back but a reload nobody in another cart
could suggest. Now: `src/components/ErrorBoundary.tsx` + `src/lib/crash.ts`.

- **Two react-router `errorElement`s, one `CrashPanel`.** A pathless route under `Layout`
  (`RouteFrame` + `RouteErrorPanel scope="route"`) catches a page that throws and renders the
  panel **inside Layout's Outlet — the tab bar survives**, so the scorer taps another tab. The
  root `Layout` route carries `RouteErrorPanel scope="shell"` for a crash in the shell itself.
- **`AppErrorBoundary`** (class, wraps `RouterProvider` in `main.tsx`) is belt-and-braces for
  anything outside the router. It does **not** see a Layout crash: react-router's built-in
  boundary sits inside it and paints "Unexpected Application Error!" first — which is exactly
  why the root route needs its own `errorElement`. Found in browser verification.
- **The crash is recorded** to `sync_meta['last_crash']` (`recordCrash`, never throws:
  message, stack ≤4000 chars, component stack, route, scope, UA). Diagnostics shows a "Last
  crash" section with Clear, and "Copy state as JSON" carries it.
- The panel's copy says what was **not** lost (saved scores, the outbox, drafts) — that is the
  only question in the cart.
- **Dev-only trigger:** `?crash=route` / `?crash=shell` (`DevCrash`, gated on
  `import.meta.env.DEV`; confirmed absent from the production bundle). Use it to see the panels.
- Tests: `crash.test.ts` (5). Full `vitest run` → **167**.

## Design refinement pass (2026-08-28) — the shape to reuse

Not a numbered phase — a tuning pass over the existing "Fairway Linen" language from an external
design brief, on branch `design-refinements` off `main`. No new tables, no logic changes.

- **Fraunces is now the `full` Fontsource build, not `wght`-only** (`src/assets/fonts/
  fraunces-latin-full-normal.woff2`, 121 KB, was 36.6 KB). The `wght`-only subset silently drops
  the `opsz`/`SOFT` axes instead of erroring — needed for the `.fx-*` classes below. Combined font
  payload is ~169 KB, over the Phase 1 checklist's ≤80 KB target; accepted, see `decisions.md
  §"Design refinement pass"`. Refresh procedure is in the `fonts.css` header comment.
- **`.fx-display` / `.fx-head` / `.fx-title` / `.fx-serif-sm`** (`index.css`, `@layer components`)
  set `opsz`/`SOFT`/`wght` tiers by rendered size — display masthead/countdown down to small serif
  labels. Applied on the home masthead, countdown digits, `PageHeader` (all page titles), round
  headlines, and the leaderboard/standings/money point figures.
- **`.leader-row`** (+ `--leader-tint` token) is the one leader/winner treatment — gold spine +
  tint background — reused verbatim on Standings' top row, the round-detail `Leaderboard`'s rank-1
  row, Money's "1st place overall" line, and Enter's "Round so far" top player. Gold is reserved
  for this; it no longer colors every row's position number unconditionally (that was the bug the
  brief called out).
- **`courseSlug(name)`** (`src/lib/format.ts`) maps a course name to `red`/`black`/`blue`/`bone`
  for the `.round[data-course]` accent system (`--red`/`--blue`/`--olive`/`--paper`). Wired into
  the Rounds list (rail), Home's round card list (swatch dot), RoundDetail's header (swatch dot).
  **The rail is `box-shadow: inset 3px 0 0 var(--course))`, not `border-left`** — a `border-left`
  version silently loses to any `border-{color}` Tailwind utility (e.g. `border-hair`) on the same
  element, because Tailwind's utilities layer outranks `@layer components` regardless of
  specificity, and `border-hair` sets all four sides via the `border-color` shorthand. Every
  element needing the rail also carries a hairline border utility, so this isn't a corner case —
  don't "simplify" it back.
- `--paper-dim`/`--paper-faint` darkened ~12% (`#4b453c`/`#4f4a41`) for direct-sun legibility —
  headroom above AA, not a contrast fix.
- **`HeroPhoto` (`Home.tsx`) recovers from a failed hero fetch.** `<picture>`/`<source>` only
  negotiate by format support — if the chosen source's *fetch* fails (dropped connection, a
  reload racing the load) there's no automatic fallback to the next source or the `<img>`'s own
  `src`. On the `<img>`'s `onError`, drop every `<source>`; the browser redoes selection and falls
  through to the guaranteed JPG. Found via a real (client-side, not deploy) failure during this
  pass's own browser verification.
- Tests: unchanged, **148** (no logic touched). `tsc -b` + `npm run build` clean.

## Round report (2026-09-06, branch `shareholder-letter`) — the shape to reuse

An **addition** under the recap card on `/rounds/:n` once the round is final (Kyle: "I love how
the board looks now, I want it as an addition" — the recap is untouched). Mocked first as a
"Shareholder Letter" on the `BOD27 Wild Ideas` design canvas, then **de-jargoned on Kyle's
call** ("drop the business jargon") — the copy is plain, per the conventions above; only the
seal and the serif carry the annual-report idea. The canvas also holds two unbuilt ideas
(Field Report wire, player Form stats).

- **`src/lib/data/report.ts` `buildRoundReport(n, db) → ReportVM | null`** — pure, same rule as
  every builder. Null unless `buildRoundRecap(...).act === 'final'` (official *or* all scores
  in). Four short paragraphs as `ReportSeg[][]` (`strong` marks a derived fact): who won and by
  how much (+ "was behind at the turn" off `holeLeaders[8]`); the hole it turned on (the last
  lead-change hole, both players' points there; "led from the 1st and was never caught"
  otherwise) + the biggest jump on the previous counting round; the worst three-hole stretch on
  the books; the week ("leads the week at N, k clear of X. Two rounds to go." / "wins the week"
  on the last round). Headline pairs the round with the week: leads / keeps / takes the week
  lead / takes the week.
- **Every player is named, once** (Kyle 2026-09-06). After the three story paragraphs, anyone
  whose last name has not appeared gets a line in a "rest of the field" paragraph (place with
  competition ties, points, gap, plus a hook: the best hole at net birdie or better, else the
  blank count at 2+); DNP players get "sat out." The check is a substring match on the last name
  across the paragraphs already built, so a new template that names someone needs no bookkeeping.
- **Copy avoids pronouns** — names only — so no template ever guesses one.
- **`src/components/round/RoundReport.tsx`** — a written account, not a second scoreboard: no
  masthead, no results table (the recap has both). Body is Fraunces at `opsz 36 / wght 450`.
  Shares as a PNG through `renderRecapImage` like the recap; footer carries
  `data-share-exclude`; button hidden where `navigator.share` is undefined (desktop preview).
- **Collapsible**: the header (eyebrow, headline, day) is the tap target; body + Share fold. Open
  by default only when `ReportVM.latest` (no later round final/in progress). The Share button
  mounts only while open, so its pre-render never captures a header-only card.
- Selector `useRoundReport(n)`; wired in `RoundDetail.tsx` directly under `<RoundRecap>`.
- **The Handicap Worksheet is gone from `/rounds/:n`** (Kyle 2026-09-06 — the report took its
  slot; `HandicapWorksheet.tsx` deleted). The `Worksheet` data on `PlayerRoundVM` stays — the
  strokes derivation is still tested in `relative-strokes.test.ts` / `handicap.test.ts`.
- Tests: `report.test.ts` (4, three-player two-round fixture asserted by hand, incl. a DNP). Full
  `vitest run` → **172**. `tsc -b` + `npm run build` clean. Verified live on `/rounds/1` and `/rounds/2`.

## Field Report (2026-09-07, branch `field-report`) — the shape to reuse

The wire: plain-English events generated from saved scores, newest hole first. A one-line strip
on Standings under the live status line; tap → `/standings/wire`. Nothing is typed. Mocked first
on the `BOD27 Wild Ideas` canvas.

- **`src/lib/data/wire.ts` `buildFieldReport(db) → WireVM | null`** — pure. Follows the
  in-progress round, else the latest final round (so the wire has content between rounds); null
  before any hole is saved. Walks holes 1..thru replaying cumulative round points; per hole, per
  completed player: a score verb ("birdies the 12th"), then one consequence, then one note.
  - **Consequence** (hole > 1 only): takes the lead / ties for the lead (6) · breaks the tie (6) ·
    caught, tied (5) · drops from a sole lead (5) · moves/slips with rank change (4) · lead
    grows/cut/holds (sole → sole). **The opening all-square is nobody's lead**
    (`noLeaderBefore`): the first to separate "takes" it, the rest "slip".
  - **Note**: streak announced at 5 and every 4 holes after; a zero after a run ≥5 says "Ends a
    run of N"; otherwise "Nth zero of the round".
  - **Field collapse**: everyone in, same points, nobody moved → one line ("Field pars the 11th.
    No movement."). Never on hole 1.
  - **CTP** on a par 3 with a recorded winner → its own line (notability 3).
  - Clock per hole = latest `client_updated_at_effective` on that hole, via `formatClock` (ET, no
    suffix). The Phase 4 seed's stamps are Jan 2026 so they all read the same — real saves won't.
- `useFieldReport()` returns `undefined` while loading, `null` when there's nothing to show.
- **`FieldReportStrip.tsx`** (Standings): a **rolling ticker of the most recent events ACROSS
  holes** (newest first, capped `FEED_MAX` = 8), one every 4.5 s. **This replaced a version that
  rotated only the newest hole's events** (Kyle 2026-09-07, "it's not rotating"): a quiet current
  hole collapses to a single "No movement" line, so `events.length < 2` left it dead — the exact
  case real data hits most of the time, and the one my desktop test masked by injecting a second
  score. The feed flattens `vm.holes[].events`, so it is ≥2 from hole 1 on (hole 1 never
  collapses). **Reduced motion suppresses the FADE, not the advance** — the changing line is
  information, so it keeps moving; only the `.wire-swap` keyframes are gated on the media query
  (the old version froze the whole rotation, a second reason it looked broken). Keyed on the
  event so the hole marker and line swap together; two lines with `line-clamp-2`, news in the
  second clause.
- **`routes/FieldReport.tsx`**: hole groups (Par · SI · clock), event rows with the player's
  ribbon colour (same `PLAYER_COLORS` slots as the recap), `leader-row` on lead/position changes.
- Tests: `wire.test.ts` (5). Full `vitest run` → **177**.

## Player form (2026-09-07, branch `player-form`) — the shape to reuse

The third canvas mockup: what the stored scores say about how a player has actually played.
Expanded from a row on the Players page, same collapsible pattern as the round report.

- **`src/lib/data/form.ts` `buildPlayerForm(db) → Map<playerId, PlayerFormVM>`** — pure, built
  for the whole field at once (one `buildRoundDetail` per round, reused across players — the
  same shape as `buildPlayerCourseHandicaps`). Counts **final + in_progress rounds only**; a
  player with no completed hole is absent from the map (the row then has no expand affordance).
  - `bestRun` — longest run of consecutive holes with points, **within one round** (runs don't
    cross rounds). Ties → more points, then the later round.
  - `worstStretch` — lowest three consecutive *completed* holes across rounds. Ties → earliest
    (round, hole), so the figure doesn't jump as later rounds match it.
  - `front`/`back` — `{points, holes}` per nine. **The verdict compares points PER HOLE, not raw
    totals** (mid-round the front has more holes in it): `splitLean` is front/back/even, and
    `splitNote` quotes both rates. Both nines need ≥5 holes (`MIN_NINE_HOLES`) or both are null.
    A tile showing "38 · 22" beside "even either way" is why — always show the hole counts.
  - `strips` — **one per round the player actually played, newest first** (a DNP round is absent
    entirely), so two rounds of form compare without tapping (Kyle 2026-09-07, chosen off a
    two-option mockup against round tabs). `complete` drops the "thru N" from the header.
    **Every strip is 18 cells wide whatever the round's cutoff**: a 15-hole round rendered
    15-across has wider cells and its hole 8 does not sit above the next strip's hole 8, which
    is the entire point of stacking them. `FormCell.counted` is false past the cutoff and renders
    as a hairline, distinct from a counted-but-unplayed hole's outline.
- **`src/components/PlayerForm.tsx`** — three tiles + one hole strip per round, with the legend
  rendered **once** under the last strip. **Five points bands, not
  three**: net Stableford lives on 1–2 points, so one shared grey made every strip flat and
  uninformative. Ramp is red (0) · grey (1) · faint olive (2, par) · olive (3+) · gold ring
  (net eagle); unplayed is an outline. Tile labels reserve two lines (`min-h-[2.5em]`) so
  "Front · Back" wrapping doesn't drop its figure below the other two.
- **Players page**: **the whole collapsed row is the toggle** — header *and* the handicap strip,
  with `py-4` on the button itself, not the `<li>` (Kyle 2026-09-07, "the players card feels
  weird": the row was 161px tall with only the top 44px tappable, so 73% of the card was dead;
  the `<li>`'s own padding was another 32px of it). Course handicaps stay visible either way —
  they're what gets looked up on the tee — but as **one compact line** (`courseShortName`, `·`
  separated) rather than a three-line ragged wrap; the row is now ~106px and all four players
  fit. The Form panel renders **outside** the button so no panel is nested in a control.
  `PlayerCardVM.form` is the carrier; screens still import only from `selectors.ts`.
- `courseShortName` ("Streamsong Red" → "Red") now lives in `src/lib/format.ts`. It had been
  copy-pasted privately into `compute.ts` and `report.ts`; both now import the shared one.
- Tests: `form.test.ts` (7). Full `vitest run` → **184**.

## The shell is the only scroller (2026-09-07) — don't regress this

`Layout`'s `<main>` carries **`overflow-x: clip`, never `hidden`.** Kyle, on his phone: "the
field report scroll isn't working."

Per CSS Overflow 3, `visible` on one axis computes to **`auto`** when the other axis is neither
`visible` nor `clip`. So `overflow-x-hidden` on `<main>` silently made `overflow-y: auto`,
turning it into a nested scroll container with **no definite height** (`flex-1` under
`min-h-[100dvh]`) — the shape iOS Safari swallows touch scrolling on. `clip` keeps the
horizontal clipping and leaves `overflow-y: visible`, so the document stays the sole scroller.

- It went unnoticed for months because **every page fit in one or two flicks**: Standings 1.3
  screens, Players 1.2, Money 2.0, round detail 2.1. The **Field Report is 4.3 screens** and
  needs sustained momentum, so it surfaced there first — and will grow to ~6 screens by the end
  of an 18-hole round.
- `overflow: clip` is Safari 16+. On anything older the declaration is dropped and the axis
  falls back to `visible` — a wide child could then scroll the page sideways, which is a
  degradation, not a break.
- **Could not be reproduced on-device here** (the iOS Simulator needs a full Xcode install; this
  Mac has command-line tools only). Verified structurally instead: `<main>` computes
  `clip / visible`, no scroll container remains in the ancestor chain, the document scrolls its
  full 2693px range, and no page 
  from Home to Rules has horizontal overflow at 375px.
- Anything that needs its own horizontal scroll (the scorecard table, the round-by-round table)
  keeps its **own** `overflow-x-auto` wrapper. That is the right place for it — never the shell.
- **The top and tab bars are `position: fixed`, not sticky** (Kyle 2026-10-25, screen recording on
  his iPhone). Once Enter fit one screen the page overflowed by ~2px, and on iOS a drag
  rubber-banded the document and took the sticky bars with it: tab bar floating mid-screen,
  blank band below, top bar gone. Each bar publishes its height (`usePublishedHeight` →
  `--topbar-h` / `--tabbar-h`), the shell reserves both as padding, and `<html>` has
  `overscroll-behavior-y: none`. Enter's Save bar is still sticky, at `bottom: var(--tabbar-h)`.

## Phase 9 — Polish (2026-09-07, branch `phase-9-polish`) — the shape to reuse

The polish pass. **No new tables, no schema change, no scoring change.** Photo upload is
deliberately out (Kyle: "don't need photos") — `photo_url` still passes through unchanged.

- **Code-splitting.** Route components are `React.lazy` (`src/router.tsx`); **Home stays
  eager** (landing page, no Suspense flash). One `<Suspense>` boundary wraps the `<Outlet>` in
  `RouteFrame` (`ErrorBoundary.tsx`) — it sits inside Layout so the tab bar stays up while a
  chunk loads, and under the route error boundary. Vendors are split in `vite.config.ts`
  `build.rollupOptions.output.manualChunks` (`react-vendor` / `supabase` / `db-vendor`).
  `modern-screenshot` is a **dynamic `import()` inside `renderRecapImage`** (`recapImage.ts`),
  not a static import — it only loads when a share image is actually rasterised. Result: main
  app chunk **847 KB → 118 KB**, no chunk over 500 KB, Vite's size warning gone. The pure
  helpers in `recapImage.ts` (`canShareFiles`, `recapImageFilename`, `SHARE_EXCLUDE_ATTR`) are
  still static — only `domToBlob` is deferred.
- **Light-only metadata caught up with Fairway Linen.** `index.html` had `class="dark"`, a dark
  `theme-color` (`#0c1013`) and `black-translucent` status bar left over from the retired
  dark-only theme (the app went light-only 2026-08-24). Now: no `dark` class, `theme-color`
  `#e9e1d0` (the `--ground` sand), status bar `default`; PWA manifest `theme_color`/
  `background_color` likewise `#e9e1d0`. **`.dark` is referenced nowhere in `src/`** — don't
  reintroduce it.
- **Hero LCP.** The Home hero is React-rendered, so the browser can't discover it from the HTML.
  A `<link rel="preload" as="image" type="image/avif" imagesrcset=… imagesizes="100vw">` in
  `index.html` (matching the AVIF `<source>`) plus `fetchPriority="high"` on the `<img>` makes
  Lighthouse's LCP-discovery insight all-green. Browsers that can't decode AVIF skip the preload.
- **Removed `public/ctp-inline.html`** — a 31 KB orphan mockup with no references that was being
  served and precached.
- **Lighthouse (real headless-Chrome run, production build, mobile):** Accessibility **100**,
  SEO 92; Performance **75** (all diagnostics green — TBT 20 ms, CLS 0; the gap is FCP/LCP over
  simulated Slow-4G, the SPA boot cost, not an asset/bundle problem). Best-practices reads 81
  **only** on `localhost` (`is-on-https` is the single fail; passes on Netlify HTTPS).
- **Perf ≥ 90 is not met in the lab** and is left that way on purpose: crossing it needs
  **prerendering Home to static HTML (SSG)** — a real architecture change, not polish. Deferred
  as a Kyle decision. The installed PWA serves from the SW precache (instant) and production adds
  Brotli/HTTP-2/CDN, so the number the trip phones see is far better than the cold lab throttle.
- **README** finished: env-vars table, Offline/diagnostics section, Deployment (Netlify env +
  Edge Function deploy + the HTTPS install/update pre-trip check), Custom-domain steps.
- Tests unchanged: `vitest run` → **184**. `tsc -b` + `npm run build` clean, no size warning.
- **How to re-measure Lighthouse locally:** `npm run build` → `npm run preview -- --port 4173` →
  `CHROME_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" npx lighthouse
  http://localhost:4173/ --form-factor=mobile --chrome-flags="--headless=new"`.

## Bone Valley card (2026-09-09, branch `bone-valley-card`) — the shape to reuse

The last placeholder is gone. Kyle photographed the printed card in the cart (the resort still
publishes no Bone Valley PDF); migration `20260909120000_seed_bone_valley_card.sql` seeds it and
publishes it.

- **Par 72 (36/36), four par 3s (3, 7, 12, 16)**, men's stroke index `5 7 13 9 1 17 15 3 11 /
  6 12 18 2 14 16 10 4 8`. Seven tees — Green 74.7/134/7190, Black 72.0/128/6600, Silver
  69.4/120/6075, Gold 63.3/105/4855, and the combos Green/Black 73.2/131/6875, Black/Silver
  70.6/125/6320, Silver/Gold 66.3/110/5430 — each with all 18 yardages. `year_opened` → 2026
  ("Established 2026" on the card).
- **The combos come off the card's ▲/▼ row exactly as on the 2021 cards** (▲ = back tee of the
  pair): `▼▼▲▲▼▼▲▼▲ / ▼▲▲▼▲▲▲▼▼`. All three combo totals reconcile to the printed figures, which
  is also what settled two illegible Black cells (16 = 185, 17 = 365): the only reading under
  which Black In = 3190 *and* every combo sums right.
- **The seed flips `data_is_placeholder` itself**, in a `do` block that re-runs the publish
  RPC's checks (18 pars, 1–18 SI permutation, rating+slope on every tee, a yardage on every
  hole×tee, seven tees) and raises otherwise — a seed can't hold a session, and a printed card
  is the same trust level as the other three seeds. The RPC remains the only *app* path.
- **The tee/yardage upserts `DO UPDATE` on conflict**, not `DO NOTHING`: the placeholder Green
  tee and its 18 null-yardage rows already existed, and any hand-typed admin edits on the hosted
  DB are superseded by the card. Stable UUIDs `bbbb0004-…-000T`, T = 1..7 in the usual order.
- Tests that needed an empty placeholder course (`write_path.sql` hard block, `admin_path.sql`
  §7/§10) now **re-open Bone Valley inside their transaction** (flag on, pars nulled) instead of
  assuming it. `seed_integrity.sql` asserts the published card (plan 23 → 25).
  `scripts/verify-card-data.py` carries the Bone Valley transcription (all 7 tees) → 0 problems.
  `scripts/verify-admin-path.sh` §4 demonstrates the empty-card refusal on a throwaway course.
- `supabase test db` → **234**. `vitest run` → 184 (no `src/` change). **Pushed to the hosted
  project by Kyle 2026-09-09** (`supabase db push`, single migration) and read back over PostgREST:
  published, 7 tees, par 3s 3/7/12/16. Production now scores Round 4.

## Home live board (2026-09-09, branch `home-live-board`) — the shape to reuse

Home's post-countdown panel (`LivePanel` in `src/routes/Home.tsx`) now carries the board
itself. **No data or scoring change** — everything reads `useStandings()` / `useRoundsList()`.

- **Three modes** from round status alone: `playing` (an `in_progress` round) → "Playing now"
  + live dot, course, "Round N of 4 · day · tee", a **saved-progress line** from
  `StandingsLiveRound` using the *same rule as the Standings status line* (`through 13`,
  `through 12–13` when the group is spread by more than a hole, `no scores in yet`, `scores
  in`) — never elapsed time; `between` → "Up next", no dot; `done` → `Complete` + "Final
  standings" / "Money" (the tab's name, not "Payouts").
- **Buttons**: playing = filled `PrimaryLink` "Enter scores" (`bg-gold-fill text-paper`, the
  app's existing filled treatment) + outlined "View standings"; labels are `whitespace-nowrap`
  at 0.78rem so two fit at 375px.
- **`HomeBoard`** renders `standings.rows` verbatim whenever `hasCountingRound` — position
  (competition ties), name, total, `formatBack`, and the per-row `formatLiveLine` (italic for
  "Not started" / "Did not play"). It replaced the old single-leader "X leads" sentence, which
  named one player on a tie. Labelled "Championship standings · All rounds · pts" so totals
  aren't read as today's. Under it, `useSyncSnapshot().pending > 0` prints a one-line "N saves
  on this phone waiting to sync" — per-row sync markers were deliberately NOT plumbed through
  compute.
- **The Field** (`FieldList`) sits above the Card until the board is up, then below it.
- **Dev-only clock: `/?now=2027-02-03T23:59:30-05:00`** (any ISO) stores an offset in
  `sessionStorage` (`bod:fakeNow`) that `nowMs()` adds to `Date.now()`; `/?now=clear` removes
  it. Gated on `import.meta.env.DEV`. Other states are reached by toggling `rounds.status` in
  the local DB; Dexie's merge never deletes scores, so **clear IndexedDB after deleting rows**.
- Verified at 375px: playing (uneven thru, DNP), between rounds, not started, all final.
  Tests unchanged (184). `npm run build` clean.

## Audit fixes (2026-09-09, branch `audit/p1-fixes`) — the shape to reuse

A full QA/product/tournament-ops audit (`audit/REPORT.md`, `audit/findings.md`) found four P1s;
these are their fixes. No scoring math changed.

- **A final round is closed to scoring** (F-009). `rpc_upsert_scores` / `rpc_upsert_ctp` refuse
  `final` (`round_final`) and `abandoned` (`round_abandoned`) rounds per cell — both are in the
  outbox's `TERMINAL_ERRORS`, so a cell queued offline and flushed after a finalize dead-letters
  instead of moving the "frozen" winner. `buildEnterHole` blocks with `reason: 'round_closed'`;
  Enter shows the way back: **admin → Reopen round** (`rpc_reopen_round`, session-gated: final →
  in_progress, `holes_counted` null, `round_money` row deleted; finalize rewrites it). Migration
  `20260910120000_lock_final_rounds.sql` re-declares the two write RPCs with the extra branch.
  **CTP on an `upcoming` round is still accepted** (unchanged; `write_path.sql` reaches the par-3
  check through it). *Still true and still a Kyle decision:* an index edit on Players re-derives
  final rounds (live index) — the only thing `round_money` freezes is the $ figure.
- **The round winner is resolved in ONE place** (F-010): `compute.ts` `resolveRoundWinnerIds()`
  (top points → countback on that round → shared only if unbreakable). **The round countback is
  hardest hole to easiest** (Kyle 2026-12-11): holes in stroke-index order, more points on the
  first that differs wins (`tiebreak.ts` `strokeIndexOrder` / `compareStrokeIndexCountback`;
  a shortened round uses only counted holes). The overall championship countback is unchanged
  (back-nine windows, `countbackHoleStages`). `money.ts`
  `resolveRoundWinner` and the recap's `winners` both read it; `RecapVM.onCountback` drives
  "takes the Red on countback" / "on countback" in the Winner · pays fact. While a round is
  live, level players still share the lead.
- **"Save tees" never changes status or override** (F-001). `src/lib/data/roundSetup.ts`
  `roundPlayerEntries()` builds the payload from the saved row (`status`, `manual_override`)
  plus the editor's choices; the Rounds editor gained a **Playing / Did not play** select per
  player (the only way to mark a DNP since the 2026-08-22 simplification removed it).
- **An expired session does not burn retry attempts** (F-021). `outbox.ts` `isAuthRefusal()`
  recognises `fn_require_session`'s 28000 / "invalid or expired session"; a `round_player` batch
  refused that way costs no attempt, `lock()`s the dead local session (PinGate re-prompts) and
  is deferred until the next online unlock (`FlushReport.authExpired`). The editor reports it
  instead of "Tees saved."
- Tests: `roundSetup.test.ts` (2), `authexpiry.test.ts` (3), `recap-winner.test.ts` (3). Full
  `vitest run` → **192**. `supabase test db` → **241** (`write_path.sql` plan 76 — final-round
  refusals + reopen; `admin_path.sql` plan 108 — reopen grant + gate).
- **Reset to upcoming** (2026-09-14, `20260914120000_reset_round.sql`): `rpc_reset_round` wipes scores,
  CTP and `round_money` and sets `upcoming` (keeps `round_players`) — the pre-trip undo for testing.
  `rpc_clear_round_scores` deliberately stays `in_progress` (mid-round re-entry). Button sits under
  Clear scores in the Rounds editor. pgTAP → **246**.
- Things that will bite: a Dexie mirror keeps rows the server deleted (F-014, unfixed) — after a
  `db reset` or "Clear scores", clear IndexedDB on the test browser or the merge keeps the
  newer-stamped ghosts and they *win* over the re-seeded rows.

## Audit P2/P3 fixes (2026-09-09, branch `audit/p1-fixes`) — the shape to reuse

The rest of the audit (`audit/REPORT.md`), after Kyle's four rulings (keep live index + lock
pre-trip + fix copy; keep final-round lock + Reopen; CTP "par or better"; money page as-is).

- **One overall-tiebreak builder.** `compute.ts buildOverallTiebreak(champs, detailByRound,
  countingRoundNumbers)` returns `{ breakTie, ctx }`; `explainOverallTiebreak(a, b, ctx)` says
  which stage decided it ("holes won 4–2" / "countback, R3 hole 18"). `buildStandings`, the
  recap week block, and `report.ts` all use it, so the **week leader is the same everywhere on
  a tie** (was raw `standingsThroughRound` → arbitrary sort order). `standingsThroughRound`
  gained an optional `breakTie`.
- **Standings tie UI.** `StandingVM.tie` (shares a position) → `formatPosition` renders `T1`;
  `formatStandingBack(position, gap)` gives `LEADER` / `LEVEL` (level on points, behind on a
  tiebreak) / `N BACK` — never `LEADER` for a countback loser. `StandingsVM.tiebreakNote` is the
  one-line "Kyle leads on holes won (4–2)". Home board uses the same helpers.
- **One round-winner rule.** `compute.ts resolveRoundWinnerIds(detail)` (top points → round
  countback → shared only if unbreakable). `money.ts resolveRoundWinner`, the recap `winners`,
  and the rounds list all read it; recap says "takes the Red on countback". Live rounds still
  share the lead. Money pools a 1st-place tie into one line.
- **Final rounds closed to scoring** (`rpc_upsert_scores`/`_ctp` refuse `final`/`abandoned`,
  terminal in the outbox; Enter blocks `round_closed`; `rpc_reopen_round` + a Reopen button).
  Migration `20260910120000_lock_final_rounds.sql`.
- **Sync/offline honesty.** `useOnlineStatus` now reads the reachability probe (admin gate
  actually trips on a dead cell); `ConnectionBadge` reuses it. `mergeStampedRows` reconciles
  server-side deletions on a full hydrate (`deleted` count) so a missed "Clear scores" DELETE
  can't leave **ghost rows** — this replaces the old "clear IndexedDB after deleting rows"
  caveat. `FlushReport.superseded` → a `'superseded'` write status + an Enter notice when
  another phone's newer value wins (no more silent revert under "Saved"). The scorecard marks
  an unsynced cell (`usePendingScoreCells`, a gold-fill underdot + legend).
- **Admin.** Finalize refusal lists the missing **hole numbers** (migration
  `20260910130000_finalize_lists_holes.sql`); `useAdminAction` gained `reset()` so a Save-tees
  clears a resolved Start-round refusal. The Rounds editor has a **Playing / Did not play**
  picker again, and "Save tees" preserves status + manual override (`roundSetup.ts`).
- Tests: `roundSetup` (2), `authexpiry` (3), `recap-winner` (3), `audit-p2` (3),
  `deletion-superseded` (5). Full `vitest run` → **201**; `supabase test db` → **241**;
  `tsc -b` + `npm run build` clean.

## Annual Report (2026-09-10, branch `annual-report`) — the shape to reuse

The trip's capstone, at the **top of Standings** once the season is complete. **No new tables,
no schema change, no scoring change** — it composes the existing builders. Mocked first on a
design canvas, then de-jargoned to plain copy (the seal + Fraunces carry the annual-report idea).

- **`src/lib/data/annualReport.ts` `buildAnnualReport(db) → AnnualReportVM | null`** — pure, same
  rule as every builder. **Gated on the FINALIZE, not "all scores in"** (Kyle 2026-09-11, "show up
  automatically after round 4 is finalized"): null while any round is still `upcoming` or
  `in_progress` — even one with all 18 scores in — and renders only once every round is `final` (or
  `abandoned`) with ≥1 `final` round. Finalize flips `rounds.status`, so the admin's hydrate refetch
  (and the Realtime `rounds` event on the other phones) updates Dexie and the board re-renders with
  the report automatically — no manual step. Then it assembles: champion + `winningsDetail` off `buildMoney`;
  final standings off `buildStandings` (competition ties → `T{n}`); each round's winner off
  `resolveRoundWinnerIds` (with `onCountback`); a settled-money block off `buildMoney`
  (`reconciliation.balanced` drives the ✓/✗ line **and** whether the letter claims "every dollar
  accounted for"); and a 4-paragraph **letter**.
- **Superlatives** (`buildSuperlatives`, the four Kyle picked): low round (best single-round total),
  longest scoring streak + net-birdies (via `buildPlayerForm` `bestRun` / counting `points>=3`),
  holes won outright (**reuses `buildOverallTiebreak(...).ctx.holesWonById`** — the same tally the
  standings tiebreak uses, so it can't disagree), roughest hole (max `netToPar`), and CTP count
  (paid outside the app, $0 here). Each tile carries `who` (first name, for the caption) **and `playerId`** — the
  letter matches players by *last name*, so it must use full names via `playerId`, not `who`, or it
  double-names someone.
- **The letter** mirrors `report.ts` at trip scale: names only (no pronouns), `strong` marks derived
  facts, **every player named once** (the `named()` last-name check → a "rest of the field" line with
  place + a superlative hook). Running week-leaders are computed on the real tiebreak chain
  (`buildOverallTiebreak` per prefix + `standingsThroughRound`), never a raw points sort — so "took
  the lead for good on the Black" names the right player on a tie.
- **`src/components/AnnualReport.tsx`** — collapsible (open by default; it's the capstone), the same
  share-as-PNG path as the recap/round report (`renderRecapImage`, footer `data-share-exclude`,
  button hidden where `navigator.share` is undefined). Uses the existing tokens: `leader-row`,
  `.round[data-course]` + `.round-rail` on the round-winner cards, `fx-*`, `eyebrow`, `tnum`.
- Selector `useAnnualReport()`; rendered at the top of `Standings.tsx` (above the live status), so
  during the trip it's simply absent.
- Tests: `annualReport.test.ts` (7, three-player two-round fixture asserted by hand — the finalize
  gate incl. all-scores-in-but-in-progress stays hidden, the champion/standings/money, the six
  superlatives, and the everyone-named letter). Full `vitest run` → **208**. `tsc -b` +
  `npm run build` clean.
- **Verified live** by pointing the dev server at a dead backend (so hydrate can't revert) and
  seeding a complete season in Dexie: the report renders correctly at 375px off real data — champion,
  numbers grid, colored round-winner rails, the reconciliation tripwire (correctly firing on a forced
  abandoned round), and the full letter naming all four players. *Gotcha for future live checks:* the
  hosted DB's hydrate races any Dexie edit back, and a console `import('/src/lib/db')` is a **separate
  module instance** from the running app's — the reliable path is to break `VITE_SUPABASE_URL` and
  restart, so cached Dexie wins.

## Strokes card (2026-09-14, branch `strokes-card`) — the shape to reuse

"How many do I get tomorrow, and on which holes" as a picture — for Photos, the group chat, or the
lock screen. Kyle's pick after a Wallet-pass discussion (no Apple developer account; the picture
gets most of the value). **No new tables, no schema change, no scoring change.**

- **`src/lib/data/strokesCard.ts` `buildStrokesCards(db) → Map<playerId, StrokesCardVM>`** — pure.
  Follows the **next round**: the lowest `in_progress` round, else the lowest `upcoming`
  (`nextRoundNumber`); empty once every round is final. One card per *playing* player of that round
  (a DNP has none and doesn't set the low). Strokes and the hole allocation come from
  `buildRoundDetail`'s worksheet + `allocateStrokes(strokesReceivedFinal, holes)`, so they are exactly
  what the scorecard will use — own playing handicap minus the low man, then by stroke index. `lowMan`
  is the first playing player (sort order) whose own strokes equal the field low; `isLowMan` says
  "plays scratch". `week` (position label / total / back label / the others' totals by last name)
  comes off `buildStandings` and is null before any round counts. `strokesCardFilename(vm, variant)`.
- **`src/components/StrokesCard.tsx`**: `NextRoundBlock` — **the card itself, rendered live** in the
  row (Kyle 2026-09-14: "you can't just look at it without creating an image") with Save card + Lock
  screen buttons under it — and `StrokesCardImage` (the picture; `compact` is the 390px version used
  both in the row and in the lock-screen frame). Shares through `renderRecapImage` like the recap/reports; both variants are
  **pre-rendered after `document.fonts.ready`** (iOS gesture rule). The two source frames are laid out
  **off-screen** (`fixed left-[-10000px]`, 540px and 390×844), never `display:none` — a hidden element
  has no layout and rasterises to nothing. Output: 1080×~1140 and 780×1688 PNGs, ~180 KB each. Buttons
  hidden where `navigator.share` is undefined (desktop).
- **The Players tab is the only way in** (Kyle 2026-09-14: "I don't need the strokes link" — a Home
  link was built and removed the same day; don't re-add one).
- **Entry point: the Players tab.** `PlayerCardVM.strokesCard` (selectors); `Players.tsx` renders
  `NextRoundBlock` at the top of a player's opened panel, above Form. A row is now **expandable when
  either form or a strokes card exists** — before the trip there is no form, and the card is the
  reason to open a row. The buttons live inside the panel, not the row (the row is the toggle button).
- Tests: `strokesCard.test.ts` (7). Full `vitest run` → **215**. `tsc -b` + `npm run build` clean.
  Browser-verified at 375px with a polyfilled `navigator.share` capturing the files (the desktop
  preview has no share sheet); the real sheet is a pre-trip phone check like the recap's.

## Player card (2026-09-14, branch `player-card`) — the shape to reuse

Kyle on the opened Players row: "it doesn't add much." It showed how a player *scored* but not what
it *meant*. Mocked on the `Player Card` canvas, then built. **No new tables, no schema change, no
scoring change.** An opened row now reads: where he stands → what he gets tomorrow → how the
rounds went.

- **`src/lib/data/playerWeek.ts` `buildPlayerWeek(db) → Map<playerId, PlayerWeekVM>`** — place
  (`T2` on a shared place, else ordinal), total, `backLabel` ("Leader" / "Level for the lead" /
  "Level with Kyle" / "4 back of Kyle"), `throughLabel` ("R3 live" / "through R3"), and
  **`wonCents` = round-winner money from FINAL rounds only** — a live round's provisional winner
  and the 1st/2nd championship places are deliberately excluded, so "won so far" means won. Reads
  `buildStandings` + `buildMoney`, so it can't disagree with either tab. Empty before a round counts.
  Rendered by `WeekLine` in `Players.tsx`, above the strokes card.
- **`form.ts` rewritten around three stats that start arguments.** `vsIndex` — points per 18
  holes against 36 (net par pays 2), so "4 over the index a round" ≈ strokes; scaled per hole so a
  half-played round doesn't drag it; `verdict` + `note` quote the low (or best) *complete* round by
  course. `zeros`, `netBirdies` (3+). **`holesWon` reuses `buildOverallTiebreak(...).ctx.holesWonById`**
  — the standings' own tally — so a pick-up hole is unwinnable here too. **Gone:** `worstStretch`,
  `front`/`back`/`splitLean`/`splitNote` (a 27-hole nine is noise) and the per-row legend.
  **Kept:** `bestRun` — the Annual Report's "Longest streak" superlative reads it; it just isn't
  a tile any more (an 18-hole "run" is only "no blanks" in net Stableford).
- **Every strip carries a result** (`FormStrip.result`): on a final round the winner is whoever
  `resolveRoundWinnerIds` names (so it matches the recap and Money) → "Won" / "Shared"; a player
  level on points who lost the countback is placed *behind* (`onCountback`). Live: "Leads" / "T1" /
  a place. Strip headers use `courseShortName` + the `.round-swatch` dot so "17 pts thru 13 | T1"
  fits at 375px.
- **`FormLegend`** renders once under the list (only when someone has form). `ordinalOf` moved to
  `format.ts` (was private in `compute.ts` and `annualReport.ts`).
- Tests: `form.test.ts` (10 — form 7 + `buildPlayerWeek` 3). Full `vitest run` → **220**.
  `tsc -b` + `npm run build` clean. Verified at 375px: week line, tiles, verdict, strips with results.

## Recap accuracy (2026-10-02, branch `recap-accuracy`) — don't regress

- **"Scores in" vs "final" is a STATUS, not a voice.** `RoundRecapVM.pending` / `ReportVM.pending`
  = every score in but `round.status !== 'final'`. The story reads as a result either way ("Chris
  takes the Red", "won by 8"); only the badge ("Scores in"), the footer ("Scores in · awaiting
  sign-off") and the payout ("$50 on sign-off", label "Winner" not "Winner · pays") wait for
  Finalize. **Kyle 2026-10-02: a provisional "tops the Red" read as weird — don't bring it back.**
- **Generated prose uses first names only** (round report + Annual Report letter; Kyle: "we know who
  we are"), the Field Report included. The every-player-named check matches first names.
- **Report and Annual Report letter BODY is the app sans, not Fraunces** (Kyle 2026-10-02, "whats up
  with the font"). Fraunces stays on headlines. The old `opsz 36 / wght 450` body also pinned
  `wght`, which overrode `font-weight` so the `strong` facts never rendered bold.
- **Field Report says "net" in the sentence** (`wire.ts scoreVerb`). Plain golf verbs only for what
  the gross score was: no stroke on the hole (gross == net) or a real gross birdie+ ("birdies the 7th
  for a net eagle"). Zeros read "blanks", never "doubles".
- **Form compares to net par, not "the index"** — strokes come off the low man, so 36 pts is net par
  off the strokes received, not the player's index. Field is still named `vsIndex`.
- No em dashes and no implementation copy ("derived on-device", "nothing is typed") in generated text.
- Tests: `recap-accuracy.test.ts` (5). Full `vitest run` → **225**.

## Narrative round report (2026-10-02, branch `narrative-report`) — the shape to reuse

Kyle wanted "more of a narrative" and picked **option A** (a ~130-word story) off three drafts.
`report.ts` was rewritten; the old four fixed paragraphs (worst stretch, biggest jump) are gone.

- **Analysis, then prose.** `buildRoundReport` first derives per-hole points, winner (via
  `resolveRoundWinnerIds`, same as recap + Money), the best of the rest, biggest deficit + hole,
  when the lead was won for good, then picks a `StoryKind`: `shared` · `late` (came from 3+ back
  after the 6th, in front for good only in the last 3) · `comeback` · `runaway` (6+) · `close`
  (≤2) · `steady`. `ReportVM.kind` and `.stretch` expose it for tests.
- **`decisiveStretch(a, b, n, after)`** (exported): over every 3–6 hole window, take the biggest
  swing, then the SHORTEST window with ≥75% of it; ties → bigger swing, bigger lead at the end,
  starts on a gaining hole, earlier. Null below a 4-point swing (then "took the lead for good on
  the Nth with a birdie"). A comeback looks only after the deficit hole.
- **Shots**: "a real eagle on the par-5 7th" is gross; "a net eagle on the 9th" only when a stroke
  made it; like shots group ("birdies on the 16th and 17th").
- **Paragraphs**: how it was decided · after (best back nine if not the winner, the winner's late
  blank and the run it ended, "only brought the margin down to N") · everyone not yet named gets
  1–2 hooks (slow start → came home in N, real eagles, real birdies, 2+ CTPs (no money claim),
  blanks), never repeating a hook kind across players, CTP aside always last · the week
  + "The Blue tomorrow, three rounds to go."
- Fixture: `src/test/reportFixture.ts` builds a Db from **points per hole** (+ strokes); `ROUND_ONE`
  is the hosted Round 1 as of 2026-10-02. Golden test of its full text in `report-narrative.test.ts`.
- Tests: `report-narrative.test.ts` (9), `report.test.ts` (4). Full `vitest run` → **234**.

## Field Report story view (2026-10-02, branch `field-story`) — the shape to reuse

Kyle wanted the Field Report in the round report's narrative style, compared it side by side
with the old line-per-player wire, and chose **story only** (2026-10-02). `wire.ts` /
`buildFieldReport` / `useFieldReport` are **deleted**; `/standings/wire` renders only the story
(route path kept), and the Standings ticker (`FieldReportStrip`) rolls the newest 8 story entries
(label as the marker, the scoreline-only turn entry skipped). The old "Field Report (2026-09-07)"
section above describes the removed wire.

- **`src/lib/data/fieldStory.ts` `buildFieldStory(db) → StoryVM`**: follows the latest live round **with a saved score** (a started-but-empty round is skipped, 2026-11-09), else
  the latest final one (its own `pickRound`); `StoryVM` carries the header fields (`live`,
  `complete`, `roundThru`, `courseName`, `dateIso`). A hole counts only when EVERY playing player has it;
  the next hole, if some are in, is a `partial` entry ("Kyle and Chris in: …. Jon and Adam still
  to post.") that calls no lead change.
- **A hole gets its own entry** when it's the 1st or last, the sole leader changes (or shared ↔
  sole), the gap moves 3+, a CTP is won, or anyone makes an eagle (real or net). Runs of other
  holes fold into one `quiet` entry ("3rd–5th"). A `turn` entry carries the scoreline after 9.
- Phrasing is full sentences, never stat-line shorthand (Kyle 2026-10-02: "Chris by 9" / "three
  for the day" read badly): "takes a 1-point lead with a net birdie" · "takes over the lead, 2
  ahead" · "Chris leads by 9" / "still leads by 10" · "to lead by 11" (lone scorer is the leader) ·
  "cuts the lead to 10" (lone scorer is the chaser) · "Chris's lead goes from 3 to 7" · "Pars all
  round." / "No change at the top." · "takes a zero" (not "blanks") · "The hole that broke it
  open:" (biggest one-hole growth of a sole lead, 4+) · "the biggest lead of the day" once (live:
  "so far") · **closest to pin is "CTP"**: "wins the CTP" / "wins a third CTP of the day". Only
  the lead fact is bold.
- Tests: `fieldStory.test.ts` (4, incl. the real Round 1 word for word). Full run → **231** (the wire's tests went with it).

## Pinned bug fixes (2026-10-10, branch `pinned-bug-fixes`) — don't regress

Four of the five bugs pinned in the 2026-09-28 review. No schema change.

- **Save resolves on enqueue, not on the network.** `saveCells`/`saveCtp` publish `queued` the
  moment Dexie has the cells and flush in the background (`flushAndReport`; one combined outcome
  when the par-3 scores + CTP flushes both settle, worst status wins). Outbox RPCs abort after
  **10 s** (`RPC_TIMEOUT_MS`) — reads as offline, costs no attempt.
- **Enter clears only what it sent.** `saveHole` snapshots the drafts before the first await;
  `clearSentDrafts` drops a cell only if its draft object is identical (a re-tap makes a new
  object). It advances only if the scorer is still on that hole and nothing on it is unsaved.
- **Hydrate's deletion pass needs a pre-fetch snapshot.** `snapshotStampedRows()` runs after the
  flush, before `fetchAll()`; `mergeStampedRows(p, before)` deletes only rows that were here,
  same stamp, when the fetch went out. Without `before` it keeps the old behaviour (tests).
- **Annual Report shared title** names every co-champion (`joinAnd`), pools 1st + 2nd into one
  money line like the Money page, and "never caught" requires leading after every round.
- **Home tee times read `rounds.tee_time`** (`teeLabel`); `trip.ts` ROUNDS is only the fallback.
- **#4 fixed (2026-10-10, branch `clear-scores-epoch`): `rounds.scores_epoch`.** Clear scores and
  Reset to upcoming bump it; `outbox.ts withEpoch()` stamps each queued score/CTP with the epoch
  Dexie holds at Save (kept off the local row); the upserts refuse a mismatch as `round_cleared`
  (terminal → dead letter). A cell without an epoch (old bundle, or a round cached before the
  column) is accepted. Side effect, accepted: a phone that hasn't heard about a clear stamps the
  old epoch, so holes it enters for the restarted round dead-letter until it hydrates.
  Migration `20261010120000_round_scores_epoch.sql` — **Kyle pushes it** (`supabase db push`);
  order vs the client deploy doesn't matter. pgTAP → **251** (`write_path.sql` plan 84).
- Tests: `save-no-wait.test.ts` (1), +3 in `deletion-superseded`, +1 in `annualReport`. Full
  `vitest run` → **237**.

## Minor review fixes (2026-10-10, branch `minor-fixes`) — don't regress

- **Precache is AVIF-only for photos** (`vite.config.ts` `globIgnores: ['assets/**/*.{webp,jpg}']`):
  5.1 MB → **1.8 MB**. The WebP/JPG fallbacks stay deployed for old browsers online; every trip
  phone (iOS 16+) takes the AVIF `<source>`. This supersedes the 6b note that the glob precaches
  every hero variant.
- **anon/authenticated have no TRUNCATE / REFERENCES / TRIGGER** on `public` tables
  (`20261010130000_revoke_truncate.sql`, incl. default privileges for `postgres`). TRUNCATE
  ignores RLS. `rls_smoke.sql` asserts it (plan 34). pgTAP → **253**. **Kyle pushes it.**
- **Tap targets**: Standings R1–R4 header links and both CourseDetail back links carry `tap`
  (44px). The Scorecard Points/Gross pill stays visually small; each half's `::after` extends
  10px above/below for a 56px hit area — so the pill must NOT get `overflow-hidden` back.

## Navigation (2026-10-10, branches `info-nav-order`, `money-off-tabbar`) — don't regress

- **Bottom tabs: Home · Standings · Enter · Rounds · Info** (`src/config/nav.tsx` `TABS`). Enter
  stays dead centre. Home's NavLink carries `end` or it lights up on every route.
- **Money is not a tab.** Reached from the `MoneyLink` row under the Standings board and Home's
  end-of-trip panel.
- **Info sub-tabs: Players · Games · Rules · Courses · Itinerary · Admin**; `/info` redirects to
  Players. `InfoLayout` has no title of its own — each sub-page's `PageHeader` is the only header
  and its `<Page>` the only content column.
- **A round's back link names its origin**: Standings' R1–R4 links pass `state.from =
  'standings'` → "‹ Standings"; anything else (Rounds list, shared link, cold start) → "‹ All rounds".
- **Home's hero shrinks to a 140px photo band (`CompactHero`) while a round is `in_progress`**
  (and the countdown is done), so Enter scores and the top of the board are on the first screen.
  Countdown, between rounds and after the last round keep the full cover.
- **Home's live buttons are Enter scores + Field report** (Standings is a tab away); the board
  heading is "Standings" / "Final standings" so it fits one line at 375px. The Field Report's back
  link reads "‹ Home" when opened from that button (`state.from = 'home'`), else "‹ Standings".

## Radio call (2026-10-11, branch `radio-call`) — the shape to reuse

A broadcaster's update, read out loud by the phone's built-in voice (Web Speech API). Offline.
**Secret on purpose** (Kyle: "bust this out without them knowing"): no button — a **triple tap
on the Field Report's title** starts it, another stops it (`useSecretCall` in `FieldReport.tsx`,
3 taps inside 700 ms). Don't add a visible button or a hint without Kyle saying so.

- **`src/lib/data/radioCall.ts` `buildRadioCall(db, todayET?) → { phase, script(rand) }`** —
  pure. Follows the live round; else the next round on its own date (first-tee preview, before
  Start round); else the last final one. Phase by holes the WHOLE group has finished: `preview`
  (0) · `early` 1–3 · `front` 4–8 · `turn` 9 · `back` 10–14 · `closing` 15–17 · `final`.
  Segments: open → recent action (the Field Report's own last two hole lines) → stretch review
  (front nine at the turn, last nine from the 12th) → color notes (zero runs, no-zero days, hot
  three holes, net-par runs, fresh real eagles, pick-ups, CTPs won so far; one player each) →
  round stakes (gap/holes-left bands + the round-winner $) → week stakes (lead changes today,
  "winning the day but X leads the week", "if it ended now" $) → next hole (yardage off the
  group's tee, par, stroke-index flavor, who gets a shot, par-3 CTP) → the finish → close.
  Final: the whole story minus "pars all round" filler, the week, what's next.
  **Round 1's preview is the trip opener** (`tournamentOpener`): the welcome, the field by FULL
  name (the only place surnames are said, said as written (Kyle 2026-12-15 dropped the Den-oh-vee respelling: it sounded wrong); Kyle says
  Aronson and Siegel read fine as written), the four days, the whole purse. CTP is paid outside the app (never "pays nothing").
  `courseRef`: "the Red/Black/Blue" but plain "Bone Valley".
  **After the last round of the trip, `finalCall` hands off to `tripFinale`**: "in the books",
  the last round's final hole (from the story), the champion by FULL name (co-champions; a
  tiebreak win quotes `StandingsVM.tiebreakNote`; one point / photo finish / statement margin
  bands), final standings, $1st/$2nd (only when places are clean), round-by-round winners via
  `resolveRoundWinnerIds`, the trip's CTP king (unique top count), the shits at the nineteenth
  hole, the goodbye. Full names appear only in the round-1 opener and the finale.
- `script(rand)` picks from line pools, so every tap is a different take; tests pass a fixed rand.
  Names only, never a pronoun (asserted). "CTP" → "closest to the pin".
- **Admin has a Play/Stop "Radio call" card** above the tabs (`components/admin/RadioCallCard.tsx`),
  behind the PIN so it stays secret, shown even offline (it's the phone's voice, not a server
  write). Its sub-line is `RadioCallVM.label`: "Trip opener, first tee" · "Round 2 · first-tee
  preview" · "Round 2 · live, through 12" · "Round 2 · the turn" · "Round 2 · round wrap" ·
  "Trip finale".
- **Variety without repeats.** Every pool holds ~8–20 takes, doubled 2026-11-08 (first entry = the original wording; new takes are appended, never inserted,
  which the tests pin with `rand = () => 0`). `compose(rand, avoid)` skips templates in `avoid` and
  returns the `used` ones; `signature(line)` masks numbers, number words and capitalized words so
  a template matches whoever it was about. The phone remembers the last 160 used (`radio_recent`).
- **Replay.** Every call played is logged word for word to `sync_meta['radio_calls']` (last 20,
  `src/lib/data/callLog.ts`, never throws). Admin's card has an "Earlier calls (N)" list with
  per-call replay. `useRadioPlayer` (`src/hooks/`) is the one player both triggers use; a token
  stops a cancelled call's own onend from clearing the call that replaced it.
  **Swipe a row left to delete it** (Kyle 2026-10-22, for misfires): a short swipe opens a Delete
  button, past half the row deletes outright (`SwipeToDelete` in `RadioCallCard.tsx`,
  `removeLoggedCall`). Its templates stay on `radio_recent`, so a deleted take doesn't come back.
  **Undo**: the last delete shows a "Deleted … · Undo" bar under the Earlier calls toggle until the
  next delete or leaving Admin (`useRadioPlayer().removed` / `undoRemove`, `restoreLoggedCall`
  puts it back in time order). The section stays up while there's an Undo, even with 0 calls left.
  The offset lives in a ref too: a fast flick's release lands before the last move's render.
- **Trip lore** (`LORE`, matched by surname): a LABEL only, in the round-1 "meet the field" line —
  "Returning co-champions, Jon Aronson and Chris Denove. Kyle Siegel. Adam Hersh, inaugural
  champion." — in that order (Kyle 2026-10-24). Kyle
  2026-10-11: "too much emphasis on the champion bit" — no backstory, no week or finale reactions.
  Don't add more lore lines without asking. **2026-10-24 (Kyle, "let the radio call have some fun,
  all calls"):** the opener's lines, the field intro (incl. a Kyle-the-app-builder tag via
  `LORE.builder`) and most pools got funnier takes; champion labels still only in the opener.
  Week lines no longer say "leads by 0" when a tiebreak splits a points tie.
- **Commentary, not a readout (Kyle 2026-11-11, branch `radio-call-sportscast`).** The round wrap
  is a highlights show (`wrapShow`): result by margin band + final scores + the round-winner $ →
  how it was won (comeback / led from the Nth / left it late, off the winner's hole-by-hole margin)
  → play of the day (real eagle > birdie-for-net-eagle > net eagle; + honorable mention) → one line
  on every non-winner with a hook (won the back nine, CTPs, slow start, fade, zeros, real birdies;
  no hook kind twice) → one blooper (winner's lone zero on the last, a 3+ zero run, a hole that
  zeroed 3+, pick-ups) → week, next up, sign-off. It no longer reads the Field Report's lines.
  Live calls' "recent action" is `holeCall` per hole (lead change, tie broken, leader's zero, hole
  won outright, gap moved 2+); a quiet hole is skipped and two quiet holes share one line. Only a
  half-finished hole and the trip finale's last hole still read the story's own line.
- **A hole in one is its own shot (Kyle 2026-11-18, branch `hole-in-one`).** `grossStrokes === 1`
  is `ace` in `fieldStory.ts shotOf`/`SHOT` and `report.ts shotKind`, checked before the
  gross-to-par bands, so a 1 on a par 3 is never "a real eagle". Radio: `holeCall` puts the ace
  ahead of everything else on the hole (no lead-in, the announcer shouts, the lead comes last as
  an afterthought); the color note stays all round; it is always play of the day in the wrap; the
  trip finale names every ace. The round report always gets a "made a hole in one" sentence.
- **Second commentary pass (Kyle 2026-11-18, "work through all of them", branch
  `radio-call-round-two`).** `holeCall` = `holeAction` + extras: a real eagle is shouted on the
  hole with what it did to the lead (no lead-in, and the color note is dropped so it is said
  once); a par-3's closest-to-the-pin winner is called on the hole, even a quiet one; a **blow-up**
  (`blowUps`: gross four over par or worse, holed out) gets a line and replaces a bare "takes a
  zero". Blow-ups also outrank the other bloopers in the wrap. The turn adds `halftime`: play of
  the front nine, report cards (graded against the group's average on the nine since 2026-12-11, see below), and
  the last-place player's plight at 8+ back. After a round that isn't the first, the wrap's week
  segment is `weekWrap` (new leader / tie broken / day winner vs week leader / lead grew or
  shrank, plus a mover of the day at 4+ closed); it returns null on round 1 or a points tie and
  `weekStakes` takes over. `tripFinale` now calls the last hole via `holeCall` and adds a play of
  the trip (every hole in one, else the best shot; like shots are split by +10 if everyone else
  took a zero on the hole and +5 if its maker won that round), each non-champion's best and worst day, and a
  blooper of the week (worst blow-up, else a unique 5+ zero count). The recap card's "Shot of the
  day" says "hole in one" (`compute.ts`). Fixture: `weekDb([ROUND_ONE, ROUND_TWO])`.
  Variety pass the same day: 209 takes appended across the 73 pools these two passes added
  (most now hold 6 to 10); first entries untouched, so the pinned tests still hold.
- **A finish within three points always gets a last-hole call in the finale** (2026-11-19, branch
  `finale-last-hole`): after the margin line, where the champion and runner-up stood for the WEEK
  on the last tee and what each made (lead turned over / level / held / cut but short). The plain
  `holeCall` for the last hole plays only when the finish wasn't that close.
- **Finale weeks (2026-11-19, branch `finale-weeks`).** `tripFinale` builds `cum` / `leadAfter`
  once (cumulative points and the sole leader after each round) and uses them twice. After the
  margin and last-hole lines it says how the champion won the week: led after every round /
  took the lead for good on a given course (with the biggest earlier deficit) / only on the last
  day (having led earlier, or never). Each other player then gets ONE line from a different
  angle, best first, no angle kind twice: led the week and lost it (30) · better or worse every
  day, 3+ rounds (24) · best or worst round was the last by 3+ (16) · slow first day (14) ·
  within 3 all week (12) · plain high and low (8). A player with no angle left is skipped.
- **A gross score is "true", not "real" (Kyle 2026-11-19).** "True eagle", "true birdies", "a
  true albatross" in the radio call, the Field Report and the round report. Every older note in
  this file that says "real eagle" describes the same thing under its old name. Don't bring
  "real" back for shots; "the nerves are real" and "real money" are ordinary uses and stay.
- `src/lib/speech/speak.ts` — `pickVoice` (Premium > Enhanced > on-device, novelty voices out),
  `speakLines` queues every utterance inside the tap (iOS gesture rule), `stopSpeaking`.
- `fieldStory.ts` now exports `SHOT` / `shotOf`. Selector `useRadioCall()`.
- iOS stops speech on lock/background. Better voice: Settings → Accessibility → Spoken Content →
  Voices → English → a Premium one (per phone, one time).
- Tests: `radioCall.test.ts` (27). Full `vitest run --dir src` → **281**.
- **Pretend-trip transcript** (2026-12-03, branch `radio-sim-trip`): `npm run radio:sim`
  (`scripts/sim-radio-trip.ts`, run by `vite-node` for the `@/` alias) plays a seeded fake trip
  on the real seed data (players, cards, yardages, tee times, purse, parsed out of the seed
  migrations; everyone on the Black tees) and writes every call to `docs/radio-sim-trip.txt`:
  opener, previews, a live call per hole (`--every N`), wraps, one finale after Finalize. Uses
  the app's own `compose` + the 160-template memory. `--seed N` (default 55, a 1-point finish),
  `--scan N` lists seeds by finishing margin. Rerun after a radio change and diff.
- **Live updates lead with the news** (2026-12-03, branch `radio-headline-calls`; avg 54s → 20s
  in the pretend trip). `liveCall` (not the turn) covers the holes since the last call heard
  (`compose(rand, avoid, since)`; `since` = `lastHeardHole(calls, round, through)` off the call
  log, which now stores `round`/`through`), up to four, ranks them with `holeRank` (mirrors
  `holeAction`'s branch order: ace 100, true eagle 90, lead change 60, caught/tie broken 55,
  leader's zero 45, blow-up 40, outright 3+ 30, gap move 25, zeros/CTP/hole 1 15) and calls the
  top one, plus a second only at 40+. Big news (55+) goes before the location tag. Then: the
  round's lead only if the news didn't say it (`saysLead`); last nine once, on the call covering
  the 14th; one color note only on a quiet front/back stretch (a hole in one always); the week
  only when its leader differs from today's or on the last day, where it comes first; the purse
  at two to play; the next hole only when strokes split the group, it's a par 3, or it's the
  hardest/last (`upNext(..., brief)`); a sign-off only in the last round's closing holes. No
  generic opener. `recentAction` is gone. A recorded pick-up is said as one ("picks up"), never
  "takes a zero". `forSpeech` singularises "one holes/points/rounds". **No "Back to you"
  anywhere** (asserted); a filler cut removed 85 takes (coffee, hot dogs, excuses, sunscreen,
  group chat, porta-potty…) and trimmed "Back to you" off 32. Tests: `radioCall.test.ts` (34).
- **Analyst lines + callbacks** (2026-12-03, branch `radio-analyst-callbacks`). `compose`'s third
  arg is now `number | CallMemory` (`{ since, heard, spent }`) and it returns `Composed`
  (`lines, used, lead, spent`). **Analyst**: `swingLine` (head to head between TODAY's top two at
  both ends of the covered span, 3+; skipped when the news already names the loser on a one-hole
  span) · `roundNeedsLine` (not the last day, ≤3 to play, gap ≤4, one man second) ·
  `championshipLine` (last day, ≤3 to play, replaces the week line: "needs two on Jon to draw
  level, three to win it outright"; level → "tied for the championship", and on the last tee who
  gets a shot or "One hole, straight up") · `upNext` brief adds "It's Kyle's last shot of the
  round" (back nine, not the 18th). **Callbacks** only to what was HEARD: each logged call now
  stores `lead` (the sole lead it stated, naming the leader) and `spent` (callback keys);
  `radioMemory(calls, round, through, now)` (callLog.ts) builds the memory from calls played in
  the last 12 h (`MEMORY_WINDOW_MS`, so test runs and other trips never count; a deleted call is
  forgotten). `compose` re-checks every heard lead against current scores (a corrected card kills
  it). `lostLeadCallback` (live: a heard 4+ lead now gone, key `lost-lead:R:id`) and the wrap's
  "led by four after the 4th and finished four points back" (key `wrap-lead:R`) fire once.
  Removed takes that described unseen shots ("the last putt has dropped", the ball-mark joke).
  The simulator builds its memory through the same `radioMemory`. Tests: `radioCall.test.ts` (43).
- **Kyle's own voice** (2026-12-04, branch `radio-elevenlabs`). Edge Function `radio-voice` sends
  the call's text (lines joined by `\n`, ≤6000 chars) to ElevenLabs with secrets
  `ELEVENLABS_API_KEY` / `ELEVENLABS_VOICE_ID` (opt. `ELEVENLABS_MODEL_ID`, default now
  `eleven_v4_turbo`, see below) and streams back a 64 kbps mp3; no secrets → 503. Client
  `src/lib/speech/voice.ts` `playCall(key, lines, onDone)`: in the tap it plays 50 ms of
  generated silent WAV on one shared `<audio>` element and primes speech with a silent
  utterance (iOS gesture rule; `<audio>`, not Web Audio, so the silent switch doesn't mute it),
  then swaps the clip in when it lands. **Falls back to the phone voice** when the reachability
  probe says offline (immediately, no fetch), on any non-2xx, or after 15 s. Clips are cached
  per call `at` for the session (last 20), so a replay doesn't pay twice. `useRadioPlayer` keeps
  `playing === 'now'` for the Play button but passes the logged `at` as the cache key.
  Tests: `voice.test.ts` (5).
- **Two voices: Kyle in the booth** (2026-12-06, branch `radio-two-voices`). A line Kyle says
  starts with `HOST` (`'[Kyle] '`, `splitSpeaker`); everything else is the play-by-play voice.
  The call log keeps the mark, so replays keep both voices. `voice.ts` sends
  `{ segments: [{ voice: 'pbp' | 'host', text }] }`; `radio-voice` merges runs by speaker, asks
  ElevenLabs for each in parallel and returns the mp3s joined (`ELEVENLABS_VOICE_ID` = the
  announcer, `ELEVENLABS_HOST_VOICE_ID` = Kyle; a host line without it → 503 → phone voice).
  The phone fallback reads host lines in a second installed voice, or lower pitch if only one.
  **Kyle is a surprise, not a co-host** (Kyle's plan): the trip opener is ~45 s of straight
  coverage, Kyle introduced LAST ("the only member of the field yet to win… never finished
  better than third"), and he cuts in: the exchange ends "And what's your role this week,
  Kyle?" / "Host and color commentator." / "Who decided that?" / "[pause] [excited] Hi, [pause] Kyle Siegel. [pause] Nice to meet you." (his catchphrase; replaced "The host." 2026-12-09. `[excited]` is Kyle's pick. The inner pauses came out 2026-12-11 and went back 2026-12-16: in the opener it ran 0.1 s after "Hi" and 0.2 s before "Nice"; now ~0.5 s and ~0.4 s. Kyle: "there needs to be a break between hi and kyle siegel." Don't take them out) Those words are
  his; don't reword them. Heard once (`host-reveal` spent key); a replay gets a short version.
  Then: **every round wrap** (`hostWrap`, asked about the round), **the finale** (`hostFinale`:
  a last word by finishing place, then "presented by your host, Kyle Siegel" / "And color
  commentator"), **both nines' report cards** (see below), and on **live calls** only via
  `hostLive`: his own blow-up (no comment), his own lead change, the last-day title math, a lost
  lead the broadcast called, a big swing (he takes it as his analysis), someone else's blow-up,
  or a bad day. One moment per call; `hostMay` caps live ones at 2 a round, never the call after
  one he was in (`CallMemory.hostLast`, off the last call's `host…` spent keys), and rolls the
  compose's `rand`. **Mood** (`hostMood`): leading → "Yeah, how much time do we have?"; last
  (6+ holes in, 3+ back) → "No." / "Fair enough."; smoked (8+ back today, or 12+ on the week) →
  the play-by-play voice says he declined to rejoin, which counts as an appearance. Banter is
  about what happened, never personal. Pretend trip: ~11 appearances in 76 calls; the transcript
  marks `PBP:` / `KYLE:`. Tests: `radioCall.test.ts` (48).
- **Delivery tags + Text to Dialogue** (2026-12-06, branch `radio-tags-dialogue`). Kyle heard
  Multilingual v2 read a hole in one like a weather report. `radio-voice` now calls ElevenLabs
  **Text to Dialogue** (`/v1/text-to-dialogue`, one input per line, `voice_id` per speaker) on
  **`eleven_v4_turbo`** (`ELEVENLABS_MODEL_ID` overrides), so Kyle answers the announcer as one
  conversation; a call over 1200 chars is cut between lines into parts made at once and joined (a 10 s opener becomes ~5 s); the client now waits 25 s, not 15, before the phone voice.
  v4 ignores `style`/`speed`: emotion comes from **inline tags** in radioCall.ts's lines
  (`[excited]`, `[shouting]`, `[deadpan]`, `[chuckles]` …; lowercase in brackets, never `[Kyle]`).
  `src/lib/speech/tags.ts` `stripTags` removes them for the phone voice (`speak.ts`), the Admin
  list and `signature()` (so retagging doesn't reset the template memory). **Tests compare the
  words without tags** (`radioCall.test.ts` wraps `buildRadioCall` in `plain()`), so a tag never
  breaks a pinned line, and a test failure after tagging means a word changed. The sim transcript
  shows tags. Don't put a tag before `K: ` in a scene, or at the start of the inaugural-champion
  pool (its `^And ` replace). **Kyle reads both nines' report cards** (`reportCards`): at the turn
  and in every wrap (back nine, needs 14+ holes counted, scaled to 9 holes), then answers for his
  own grade; "smoked" here means last AND 8+ back (as in the wrap), and then the play-by-play
  reads them and notes Kyle's empty seat. `hostTurn` (the 50% turn scene) is gone.
- **Kyle takes shots at the guys** (2026-12-06, branch `radio-kyle-shots`; Kyle: "I don't always
  need to be deadpan"). Always about the card, never personal (no lore, [[radio-no-player-profiles]]):
  report cards → the worst grade below his ("Better than Jon." / "That's the whole defense.",
  "Jon, see me after class", top of the class thanks the bottom); wraps → whoever he beat ("I beat
  Jon by 5", "Somebody check on Jon") and a winner by 1–3 ("Enjoy it. It won't last."); live →
  someone else's blow-up by name and score, and a new `slip` moment when the day's sole leader
  (not Kyle) takes a zero (0.35, same `hostMay` budget); finale 2nd/3rd → a parting shot at last
  place. All appended to their pools, so `rand = 0` takes are unchanged. His tags now run
  `[laughs]`/`[teasing]`/`[smug]`/`[playful]` as much as `[deadpan]`. Pretend trip: ~16 of 76 calls.
- **Kyle's older lines retuned** (2026-12-08, branch `radio-kyle-retune`; Kyle: "do I have more
  emotions than deadpan?"). Tags only, no words: leading answers are `[excited]`/`[cheerful]`/
  `[gleeful]`, the opener's "Alright, I don't know…" `[laughs]`, "Host and color commentator."
  `[proud]`, wraps/finale laugh or get excited, the swing
  lead-ins are eager. The flat refusals when he's last ("No." / "Pass.") stay flat: that's the
  joke. Kyle's tags now lead with `[laughs]` (16). His host voice is **KKS 3**
  (`wBizz3o1lhawI9OoAG5n`, `ELEVENLABS_HOST_VOICE_ID`, set 2026-12-11; KKS 2 read too high-pitched).
- **A beat before Kyle answers** (2026-12-08, branch `radio-punchline-pauses`). Measured with
  speech-to-text word timings: KKS and KKS 2 pace the same (~3.8 words/s), and every hand-off to
  Kyle got ~0.4 s, punchlines included, so the fix is in the text, not the clone. `scene()` runs
  each Kyle reply (a `K:` part after the announcer's) through `beat()`, which prepends `[pause]`
  (~+0.2 s) unless the line already opens with a pause or a laugh. Real punchlines carry
  `[long pause]` by hand (~1 s) (the catchphrase gets only `[pause]` before it, Kyle 2026-12-09: "so it hits better"): "That's the whole defense.", "There is now.", "I
  thought it loudly.", "Then we're done here." Tags only; tests unchanged.
- **Reasons with the back-nine grades + Kyle on the round 2–4 first tee** (2026-12-09, branch
  `radio-grades-previews`). At round's end Kyle reads each grade with a reason off that nine
  (`gradeReason`): A/B good news (true birdie/eagle/ace on the Nth > N net birdies > "Not a single
  zero"), D/F bad news (an 8 on the 14th > picked up > N zeros), C both; **Kyle grades himself on his
  best moment** ("Kyle gets a C. But a true birdie on the 14th, so really a B." / A or B:
  "…Obviously."). The turn's front-nine read is unchanged (no reasons). `hostPreview` adds one
  exchange to the first-tee preview of rounds 2–4 by his week position: sole leader ("Try to keep
  up.", the catchphrase), tied ("I'm not a big sharer."), 1–11 back ("N back of Jon. What's the
  plan?" → "I like where I am" / "a medium way" / "enjoy the view"), plus day lines (warm-up /
  moving day / last day), strokes (scratch / most shots) and a shot at last place; 12+ back the
  booth says he isn't doing interviews. Tests 309.
- **Grades are against the group, not net par** (Kyle 2026-12-11, branch `radio-grades-vs-group`,
  "I'd rather be against each guy"). `GRADE(d)` takes a player's points on the nine (scaled to 9
  holes) minus the group's average: 4+ better A · 2+ better B · within 2 C · 2+ worse D · 4+
  worse F. A tight nine is all C's; a hard day fails nobody. An A or F (not Kyle's own) says how
  far: "Jon, an A. Five better than the group. A true eagle on the 18th." Reasons and Kyle's shots
  unchanged. Tests 311.
- **Everybody on a C is a joke, not a roll call** (Kyle 2026-12-11, "if we all get a C why name
  everyone"). Against the group's average, the only grade all of them can share is a C. Then Kyle
  says one line ("Everybody gets a C. I'm not reading four of them.") and the booth answers ("That's
  it?" / "That's the report."); no names, no reasons, no own-grade exchange. Smoked, the
  play-by-play says it in one line.
- **A shared grade is read once** (Kyle 2026-12-11): players on the same grade are grouped —
  "Kyle, Jon and Chris get A's. Adam, an F." On the back nine the grade comes once, then each
  reason by name ("Jon, a true eagle on the 18th."), the "But" dropped from Kyle's own; the "N
  better than the group" margin is said only for a grade held alone.
- **Trophy finale + natural-wording pass** (2026-12-15, branch `radio-trophy-finale`). The finale
  ends: the shits line → the new trophy presented by full name → Kyle ("Don't get too attached" /
  "Yet!"; Kyle's own line as champion) → "Thank you, Streamsong" → the credit, which Kyle
  cuts into with the catchphrase → "We've met, Kyle. All week." / "Same time next year, then."
  12+ back, the booth closes alone. This replaces "And color commentator" and the goodbye pool.
  **Never say who paid for the trophy, and never say the shits get settled or paid** (Kyle); the
  shits themselves stay, as jokes, in the opener, two wrap sign-offs and the finale (asserted).
  About 200 takes were reworded to sound spoken: full sentences over stat-line shorthand,
  contractions, and livelier Kyle lines. Tests 311.
- **Round winners' sports card** (Kyle 2026-12-16, branch `radio-sports-card`): every round winner
  gets a sports card "presented by Foundation Point Holdings, LLC" (sponsor always in full,
  `CARD_SPONSOR`) **on top of the round money, never instead of it**; every line says so. It is a
  "collectible" sports card in the trip opener only, just a "sports card" in each wrap (`sportsCard`,
  right after the round prize) and in the finale (after "Round by round"). Radio call only; the
  Money and Rules pages don't mention it.
- **Room between the announcer's lines** (Kyle 2026-12-30, "the transitions feel rushed"):
  `voiceSegments` (`voice.ts`) opens a play-by-play line with `[pause]` when the line before it was
  also play-by-play (~0.4 s → ~0.75 s between lines in the wrap). Added on the way to ElevenLabs only, so the
  log, template memory and phone voice never see it. Exchanges with Kyle keep their own timing.
- **The trip opens like the Masters** (Kyle 2026-12-30, after hearing The Hush and seven others):
  `mastersOpener`, one fixed script, quiet and sincere, until Kyle's entrance has been heard
  (`host-reveal`); after that a replay gets the longer pooled opener. Kyle's edits: no pace-of-play
  joke, no green jacket, **emphasize the trophy**, and the $75 a round plus the sports card with the
  sponsor on a line of its own (it's Jon's company; the announcer never explains it, that's the
  joke). It leaves out second-place money, closest to the pin and the shits. Kyle's line is "I was
  standing right here the whole time"; the rest of the exchange is unchanged. The pretend trip uses
  old seed handicaps (Adam 14.0), so its strokes don't match the live app (Adam 7.0, off scratch).
  If Kyle wins, the finale line pays it off: "I finally did it! Never better than third? Say it again!
  Say it now!" ("the man who built the app" was "dumb", Kyle; no app jokes in the ending).
- **Everyday lines are read with energy** (Kyle 2026-12-30: the app sounded flat next to the
  samples). About 250 play-by-play lines tagged `[measured]` / `[matter-of-fact]` are now
  `[energetic]` / `[upbeat]` / `[excited]`, and the next-hole and "gets a shot there" lines carry a
  tag (an untagged line reads flat). Bad news (zeros, pick-ups, last place, a blown lead) stays
  calm, and tense/serious lines and Kyle's own are unchanged. Give new announcer lines a lively tag
  unless the moment is grim or tense. Tags only, no words changed.
- **The announcer is BOD v9** (`4VhmXF7PQYsKNrUWUWdp`, `ELEVENLABS_VOICE_ID`, live since
  2026-12-30; before it BOD 1, `HHW8SbOteYCloFldGA9m`). **Kyle is KKS 4** (`HD5aSxGnMA66bPh6VFza`,
  `ELEVENLABS_HOST_VOICE_ID`, same day; before it KKS 3, `wBizz3o1lhawI9OoAG5n`).

## Enter drafts have an eraser (2026-11-11, branch `enter-discard-drafts`) — don't regress

A stray tap used to leave a hole "unsaved" with no way back ("Unsaved on 2 holes: 13, 15").

- **A draft equal to the saved cell is dropped, not kept.** `EnterPlayerVM.storedGross` /
  `storedPickedUp` are the saved values read from the raw rows (drafts not overlaid);
  `draftMatchesStored` (`drafts.ts`) compares. `setDraft` deletes instead of adding on a match,
  and an effect prunes matching drafts on the hole shown (left by another phone's save, or by
  older builds). Both compare only when the VM is for the hole shown: it lags a render behind
  paging, and comparing against the previous hole's cells would drop a real edit.
- **Discard** sits beside Save only while the hole shown has unsaved scores or a CTP pick; it
  clears both for that hole and deletes the Dexie row. Nothing reaches the outbox.
- Not done: a round's drafts are not deleted when it is reset or finalized.
- Tests: `drafts.test.ts` (+3), `enter.test.ts` (+3). Full `vitest run --dir src` → **270**.

## Opacity modifiers on token colours (2026-11-12, branch `tint-opacity-fix`) — don't regress

Tailwind 3 cannot apply an opacity to a colour defined as a bare `var(--token)`: it **drops the
class** with no warning. Every `bg-gold/10`, `bg-gold/[0.07]`, `border-gold/40`, `bg-ground/95`
(36 uses) had never rendered — no stroke-row tint on Enter, no warning-box tints, and the top
bar, tab bar and Enter's Save bar had **no background** (page text ghosted through the blur).
Kyle found it on his phone: the stroke rows weren't tinted.

- `tailwind.config.ts` colours are now `rgb(var(--X-rgb) / <alpha-value>)`; `src/index.css`
  carries a `--X-rgb` channel triplet beside each hex token. **Change a hex, change its triplet.**
- `hair` / `hair-strong` are `rgb(var(--paper-rgb) / calc(0.14|0.24 * <alpha-value>))`.
- Component CSS in `index.css` still uses the hex `var(--token)` directly; that is fine.
- Check after touching colours: `grep 'bg-gold' dist/_assets/*.css` must find the `/` classes.

## Enter rows darken when scored (2026-11-12, branch `tint-opacity-fix`) — don't regress

Kyle's idea, and his words when it wasn't there: "it doesn't go darker on my phone." A player's
row on Enter gets `bg-gold/[0.14]` as soon as it has a score or a pick-up (a draft counts, so
it darkens on the tap, before Save). The light rows are the players still missing.

- **The tint no longer means "gets a stroke."** That keeps the brass left bar, the bold
  "1 stroke here" and the pips. Don't put a background back on stroke rows: a blank stroke
  row would read as entered.
- Every row is `-mx-3 px-3` so the tint bleeds 12px into the page gutter and names stay on the
  page's column. A did-not-play row never darkens.
- 14% keeps "1 stroke here" at 4.65:1 on the tint; much stronger drops it under 4.5.

## "Hole N saved" bar on Enter (2026-11-12, branch `enter-saved-bar`) — the shape to reuse

Save advances to the next hole, where nothing said the last one went in. `savedToast` (the hole
just saved) is set in `saveHole` beside `justSaved` and cleared by a 2.5 s timer
(`SAVED_TOAST_MS`). It renders in the message slot under the Save button, after the error /
"still need" / CTP-blocked lines and **before** "Unsaved on N holes", which comes back when it
clears. Right-hand text is "on this phone · syncing", or "syncs when online" off
`useOnlineStatus`. Colour is the new `--olive-deep` token (`#5a5f0d`, light text 6:1); `--olive`
is too pale for light text. The slot grows ~20px while the bar is up; nothing below is tappable.

## December audit fixes (2026-12-29, branch `audit-fixes`) — don't regress

From the full read-through of 2026-12-28. No migration; `rpc_abandon_round` already existed.

- **The live round is the LATEST in-progress one.** `src/lib/data/currentRound.ts`
  `currentLiveRoundNumber` is the only place that decides; Home, Standings, Enter, the strokes card
  and the radio call use it. Never `.find(status === 'in_progress')`: with Thursday not finalized,
  that opened Enter on Thursday.
- **Abandon round** is back in the Rounds editor (upcoming or live; undo with Reset to upcoming).
  Its winner money is spread over the counting rounds (`compute.ts roundPurses`, the brief's rule),
  capped at what the pot holds so a misconfigured purse is still flagged. Read a round's prize from
  `roundPurses`, not from `purse_amounts.round_winner_cents`. The server's `round_money` mirror
  still freezes the flat amount; the client never reads it.
- **Outbox**: a 5xx/429/408 is an `OutageError`: no attempt used, reported as offline. Anything that
  dead-letters has its local row's stamp removed (`releaseLocalRow`) and triggers a hydrate
  (`setOnRefused`), so a refused score can't out-rank the server on that phone.
- **An offline unlock** shows a second PinGate in Admin once there is a signal, and Save tees says
  "Saved on this phone only" (`CheckedResult.note`). PinGate flushes the outbox after any unlock.
- **Scores in = result everywhere**: the rounds list, form strips, recap and Money all use
  `resolveRoundWinnerIds` once every score is in. `RecapStanding.position` puts a countback loser
  2nd. `RecapHoleLeaders.leader` is the SOLE leader (null when level, drawn neutral on the ribbon);
  drawing level is not a lead change. Standings arrows rank the earlier rounds on the real tiebreak.
- **Rounding** snaps to nine decimals first (index 11.3 on the Black's Black/Silver tee is exactly
  10.5 and floats to 10.4999).
- **Radio call**: a quiet stretch says "nothing changes" only if the leaders AND the gap are the
  same as before it; a news line from an older hole is followed by where the lead is now; the finale
  never says who led the day. A call counts as heard only when it plays to the end
  (`LoggedCall.heard`), and Admin plays never use up Kyle's opener reveal (`rehearsal`).
- **No regex lookbehind in `src/`**: Safari before 16.4 fails to parse the whole bundle.
- Tests: `audit-2026-12.test.ts`, `refused.test.ts`. Full run → **335**.
