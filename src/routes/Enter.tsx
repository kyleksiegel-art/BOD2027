import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { Page } from '@/components/Page'
import { PageHeader } from '@/components/PageHeader'
import { PlayerEntryRow } from '@/components/enter/PlayerEntryRow'
import { canClaimCtp, useEnterHole, usePendingHoles, useRoundChoices } from '@/lib/data/selectors'
import type { EnterDraft } from '@/lib/data/compute'
import { saveCells, saveCtp, subscribeWriteState, getWriteState } from '@/lib/data/mutations'
import { draftMatchesStored, loadEnterDrafts, putEnterDraft } from '@/lib/data/drafts'
import { currentLiveRoundNumber } from '@/lib/data/currentRound'
import { courseShortName } from '@/lib/format'
import { useOnlineStatus } from '@/hooks/useOnlineStatus'

function useWriteState() {
  return useSyncExternalStore(subscribeWriteState, getWriteState, getWriteState)
}

/** Unsaved edits, per hole, per player. Cleared for a hole once its save succeeds. */
type DraftsByHole = Record<number, Record<string, EnterDraft>>

const EMPTY: Record<string, EnterDraft> = {}

/** How long the "Hole N saved" bar stays up after Save. */
const SAVED_TOAST_MS = 2500

export default function Enter() {
  const rounds = useRoundChoices()
  const write = useWriteState()
  // A scorecard cell on the round page links here with the round and hole to fix. Without
  // it (the Enter tab) the defaults below apply: the live round, the group's current hole.
  const jump = useLocation().state as { round?: number; hole?: number } | null

  const [roundNumber, setRoundNumber] = useState<number | null>(jump?.round ?? null)
  // null until the round's data is in: the screen then opens on the first hole the group
  // hasn't finished, not on the 1st. Reset to null whenever the round changes.
  const [hole, setHole] = useState<number | null>(jump?.hole ?? null)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [roundsOpen, setRoundsOpen] = useState(false)
  // Which hole was most recently saved, so an untouched hole doesn't claim "Saved".
  const [justSaved, setJustSaved] = useState<number | null>(null)
  // The hole whose save is being announced. Save moves the screen to the next hole, where
  // nothing would otherwise say the last one went in, so a "Hole N saved" bar shows under
  // the Save button for a moment (Kyle 2026-11-12). Cleared by the timer below.
  const [savedToast, setSavedToast] = useState<number | null>(null)
  const online = useOnlineStatus()
  useEffect(() => {
    if (savedToast === null) return
    const t = setTimeout(() => setSavedToast(null), SAVED_TOAST_MS)
    return () => clearTimeout(t)
  }, [savedToast])

  // Nothing is written until Save is tapped, so unsaved edits have to survive paging
  // between holes — otherwise walking back to check hole 12 would throw away hole 13.
  const [drafts, setDrafts] = useState<DraftsByHole>({})
  // Closest-to-pin winner per hole, unsaved until Save. undefined key = untouched; a value
  // of null is the explicit "no winner". Cleared for a hole once its save succeeds.
  const [ctpDrafts, setCtpDrafts] = useState<Record<number, string | null>>({})
  // The same maps in refs. React state does not settle within a single frame, so two taps
  // landing in one frame would both read the pre-tap value and one increment would vanish.
  // The ref is the value the next tap computes from; the state is what renders.
  const draftsRef = useRef<DraftsByHole>({})
  const ctpRef = useRef<Record<number, string | null>>({})
  // Which round the refs currently hold drafts for. Drafts are persisted in Dexie per
  // round and reloaded when this changes, so a force-quit between holes loses nothing.
  const draftsRoundRef = useRef<string | null>(null)

  // Default to the round actually being played; failing that, the first one not yet final.
  useEffect(() => {
    if (roundNumber !== null || !rounds || rounds.length === 0) return
    const live = currentLiveRoundNumber(rounds.map((r) => ({ round_number: r.roundNumber, status: r.status })))
    const next = rounds.find((r) => r.status === 'upcoming')
    setRoundNumber(live ?? (next ?? rounds[0]).roundNumber)
  }, [rounds, roundNumber])

  const holeShown = hole ?? 1
  const { vm, loading } = useEnterHole(roundNumber ?? 1, holeShown, drafts[holeShown] ?? EMPTY)
  // Until the round default resolves, `vm` is built for round 1 as a placeholder. Nothing
  // below may act on it: a finished round 1 would otherwise hand a live round its 18th hole.
  const vmIsForRound = vm !== null && roundNumber !== null && vm.round.round_number === roundNumber
  const roundId = vmIsForRound ? vm.round.id : null
  const firstOpenHole = vmIsForRound ? vm.firstOpenHole : null

  // Round changed (or first load): pull this round's unsaved holes back out of Dexie, then
  // land on the group's current hole. The round-id check discards a stale load if the
  // picker was tapped again before the first one resolved.
  useEffect(() => {
    if (!roundId) return
    let cancelled = false
    void loadEnterDrafts(roundId).then((rows) => {
      if (cancelled) return
      const nextDrafts: DraftsByHole = {}
      const nextCtp: Record<number, string | null> = {}
      for (const r of rows) {
        if (Object.keys(r.players).length > 0) nextDrafts[r.hole_number] = r.players
        if (r.ctp_touched) nextCtp[r.hole_number] = r.ctp_winner
      }
      draftsRef.current = nextDrafts
      ctpRef.current = nextCtp
      draftsRoundRef.current = roundId
      setDrafts(nextDrafts)
      setCtpDrafts(nextCtp)
    })
    return () => {
      cancelled = true
    }
  }, [roundId])

  useEffect(() => {
    if (hole === null && firstOpenHole !== null) setHole(firstOpenHole)
  }, [hole, firstOpenHole])

  // Drafts that already say what is saved are dropped: left over from before a save on
  // another phone, or from an older version that kept every tap. Only for the hole shown,
  // and only once this round's drafts are loaded and the VM has caught up with the hole.
  const shownDrafts = drafts[holeShown]
  const vmPlayers = vmIsForRound && vm.hole?.holeNumber === holeShown ? vm.players : null
  useEffect(() => {
    if (!shownDrafts || !vmPlayers || draftsRoundRef.current !== roundId) return
    const current = draftsRef.current[holeShown]
    if (!current) return
    const kept: Record<string, EnterDraft> = {}
    for (const [pid, d] of Object.entries(current)) {
      const stored = vmPlayers.find((p) => p.playerId === pid)
      if (!stored || !draftMatchesStored(d, stored)) kept[pid] = d
    }
    if (Object.keys(kept).length === Object.keys(current).length) return
    const next = { ...draftsRef.current }
    if (Object.keys(kept).length > 0) next[holeShown] = kept
    else delete next[holeShown]
    draftsRef.current = next
    setDrafts(next)
    persistHole(holeShown)
    // persistHole reads refs only; it is stable in everything that matters here.
  }, [shownDrafts, vmPlayers, holeShown, roundId])
  // Holes recorded on this phone but not yet acknowledged by the server. Distinct from a
  // draft: a draft is not recorded anywhere, a pending hole is recorded and merely owed.
  const pendingHoles = usePendingHoles(vm?.round.id ?? null)

  /** Write one hole's unsaved state through to Dexie — or drop its row when nothing is left. */
  function persistHole(h: number) {
    const rid = draftsRoundRef.current
    if (!rid) return
    const touched = Object.prototype.hasOwnProperty.call(ctpRef.current, h)
    void putEnterDraft({
      round_id: rid,
      hole_number: h,
      players: draftsRef.current[h] ?? {},
      ctp_touched: touched,
      ctp_winner: touched ? (ctpRef.current[h] ?? null) : null,
    })
  }

  /** The saved cell for a player on the hole shown, or null while the VM is still for
   *  another hole or round (it lags a render behind paging) — then nothing is compared. */
  function storedCell(playerId: string) {
    if (!vmIsForRound || vm.hole?.holeNumber !== holeShown) return null
    return vm.players.find((p) => p.playerId === playerId) ?? null
  }

  function setDraft(playerId: string, draft: EnterDraft) {
    const h = holeShown
    const forHole = { ...(draftsRef.current[h] ?? {}) }
    // An edit that lands back on the saved value is not an edit: forget it, so a stepper
    // nudged up and back doesn't leave the hole "unsaved".
    const stored = storedCell(playerId)
    if (stored && draftMatchesStored(draft, stored)) delete forHole[playerId]
    else forHole[playerId] = draft
    const next = { ...draftsRef.current }
    if (Object.keys(forHole).length > 0) next[h] = forHole
    else delete next[h]
    draftsRef.current = next
    setDrafts(next)
    persistHole(h)
  }

  /** Throw away everything unsaved on the hole shown: scores and the closest-to-pin pick. */
  function discardHole() {
    const h = holeShown
    const nextDrafts = { ...draftsRef.current }
    delete nextDrafts[h]
    draftsRef.current = nextDrafts
    setDrafts(nextDrafts)
    const nextCtp = { ...ctpRef.current }
    delete nextCtp[h]
    ctpRef.current = nextCtp
    setCtpDrafts(nextCtp)
    persistHole(h)
  }

  function setCtpDraft(winner: string | null) {
    const h = holeShown
    ctpRef.current = { ...ctpRef.current, [h]: winner }
    setCtpDrafts(ctpRef.current)
    persistHole(h)
  }

  /**
   * After a save, drop the drafts that were sent — and only those. A draft object is replaced
   * (never mutated) on every tap, so identity says whether a cell was touched again after
   * Save snapshotted it; a correction tapped in that window stays as an unsaved draft.
   */
  function clearSentDrafts(h: number, sentPlayers: Record<string, EnterDraft> | null, sentCtp: boolean) {
    if (sentPlayers) {
      const forHole = { ...(draftsRef.current[h] ?? {}) }
      for (const [pid, d] of Object.entries(sentPlayers)) if (forHole[pid] === d) delete forHole[pid]
      const rest = { ...draftsRef.current }
      if (Object.keys(forHole).length > 0) rest[h] = forHole
      else delete rest[h]
      draftsRef.current = rest
      setDrafts(rest)
    }
    if (sentCtp) {
      const rest = { ...ctpRef.current }
      delete rest[h]
      ctpRef.current = rest
      setCtpDrafts(rest)
    }
    persistHole(h)
  }

  if (loading || !rounds || roundNumber === null || hole === null) {
    return (
      <Page>
        <PageHeader eyebrow="Hole by Hole" title="Enter Scores" />
        <p className="mt-6 text-paper-dim">Loading…</p>
      </Page>
    )
  }

  if (!vm) {
    return (
      <Page>
        <PageHeader eyebrow="Hole by Hole" title="Enter Scores" />
        <p className="mt-6 text-paper-dim">That round doesn’t exist.</p>
      </Page>
    )
  }

  const canEdit = vm.blocked === null && vm.hole !== null
  const holeDrafts = drafts[hole] ?? EMPTY
  const dirtyHoles = Object.keys(drafts)
    .map(Number)
    .filter((h) => Object.keys(drafts[h] ?? {}).length > 0)
    .sort((a, b) => a - b)
  const holeIsDirty = Object.keys(holeDrafts).length > 0

  // Closest-to-pin, scored inline on the par 3s. The stored winner comes from the VM; an
  // unsaved pick overlays it. null = "no winner", undefined = untouched.
  const ctpEligible = vm.hole?.ctpEligible ?? false
  const ctpStored = vm.hole?.ctpWinnerId
  const ctpTouched = Object.prototype.hasOwnProperty.call(ctpDrafts, hole)
  const ctpCurrent = ctpTouched ? ctpDrafts[hole] : ctpStored
  const ctpIsDirty = ctpTouched && ctpDrafts[hole] !== ctpStored
  const dirty = holeIsDirty || ctpIsDirty

  // A hole isn't saved until every playing player has a score on it — a gross or a pick-up.
  // Drafts are already overlaid into vm.players (buildEnterHole), so this counts unsaved
  // edits alongside cells saved earlier: editing one player of an already-complete hole
  // still passes, but a fresh hole stays locked until the fourth score is in.
  const playing = vm.players.filter((p) => p.status === 'playing')
  const stillNeed = playing.filter((p) => p.gross === null && !p.pickedUp).map((p) => p.name)
  const allEntered = playing.length > 0 && stillNeed.length === 0

  // Closest to pin needs par or better. Over-par players can't be picked, and a pick whose
  // score later goes over par blocks Save until it's changed, so a bogey is never a CTP.
  const ctpPick = ctpEligible && ctpCurrent ? playing.find((p) => p.playerId === ctpCurrent) : undefined
  const ctpBlocked = ctpPick !== undefined && vm.hole !== null && !canClaimCtp(ctpPick, vm.hole.par)

  /** A stepper tap. `stored` is the value on screen; an unsaved edit outranks it. */
  function step(playerId: string, delta: number, stored: number) {
    const current = draftsRef.current[holeShown]?.[playerId]?.grossStrokes ?? stored
    setDraft(playerId, {
      grossStrokes: Math.min(25, Math.max(1, current + delta)),
      pickedUp: false,
    })
  }

  function togglePickedUp(playerId: string, pickedUp: boolean) {
    // Un-picking-up clears the cell back to "not entered yet" rather than inventing a score.
    setDraft(playerId, { grossStrokes: null, pickedUp: !pickedUp })
  }

  async function saveHole() {
    if (!vm || !dirty) return
    // `hole` is non-null once this renders; the hoisted declaration cannot see that narrowing.
    const h = holeShown
    // Snapshot what is being sent before the first await: taps can land while Dexie writes.
    const sentPlayers = holeIsDirty ? { ...holeDrafts } : null
    const sentCtpWinner = ctpIsDirty ? (ctpDrafts[h] ?? null) : undefined
    // Scores and CTP are one Save. saveCells/saveCtp each resolve true once the entry is
    // durably queued — offline included — and false only if this device could not record it
    // at all, and then the edits stay put.
    if (sentPlayers) {
      const ok = await saveCells(
        Object.entries(sentPlayers).map(([playerId, d]) => ({
          roundId: vm.round.id,
          playerId,
          holeNumber: h,
          grossStrokes: d.grossStrokes,
          pickedUp: d.pickedUp,
        })),
      )
      if (!ok) return
      clearSentDrafts(h, sentPlayers, false)
    }
    if (sentCtpWinner !== undefined) {
      const ok = await saveCtp({
        round_id: vm.round.id,
        hole_number: h,
        player_id: sentCtpWinner, // string winner, or null for "no winner"
        distance_feet: null, // distance is not tracked
      })
      if (!ok) return
      // Same rule as the scores: a pick changed after Save stays unsaved.
      clearSentDrafts(h, null, ctpRef.current[h] === sentCtpWinner)
    }
    setJustSaved(h)
    setSavedToast(h)
    // Save is gated on every playing player being in, so a saved hole is a finished hole:
    // move on to the next one. The "Saved" state stays on the hole left behind, so paging
    // back confirms it. The 18th stays put — there is nowhere to go. Only advance if the
    // scorer is still on the saved hole and left nothing unsaved on it; never yank them off
    // a hole they paged to, or past a correction they just made.
    const leftUnsaved =
      Object.keys(draftsRef.current[h] ?? {}).length > 0 ||
      (Object.prototype.hasOwnProperty.call(ctpRef.current, h) && ctpRef.current[h] !== ctpStored)
    if (h < 18 && !leftUnsaved) setHole((cur) => (cur === h ? h + 1 : cur))
  }

  return (
    <Page className="pt-3">
      {/* Compact masthead. Enter is the screen used 72 times a round, so the hole, all four
          players and Save get the room: the round picker folds behind one tap (mid-round
          nobody switches rounds) instead of a page title plus four always-on chips. */}
      <header className="flex items-center justify-between gap-3">
        <h1 className="eyebrow">Enter scores</h1>
        <button
          type="button"
          onClick={() => setRoundsOpen((o) => !o)}
          aria-expanded={roundsOpen}
          aria-label={`Round ${vm.round.round_number}, ${vm.course.name}. Change round`}
          className="tap flex items-center gap-1.5 text-[0.95rem] text-paper"
        >
          <span className="font-semibold">R{vm.round.round_number}</span>
          <span className="text-paper-dim">· {courseShortName(vm.course.name)}</span>
          <span aria-hidden className="text-[0.8rem] text-paper-faint">{roundsOpen ? '▴' : '▾'}</span>
        </button>
      </header>

      {/* Round picker */}
      {roundsOpen ? (
        <div className="mt-3 grid grid-cols-4 gap-2">
          {rounds.map((r) => (
            <button
              key={r.roundNumber}
              type="button"
              onClick={() => {
                setRoundsOpen(false)
                if (r.roundNumber === roundNumber) return
                setRoundNumber(r.roundNumber)
                // Opens on that round's current hole once its data is in. Its drafts are
                // reloaded from Dexie by the round effect; blank the refs meanwhile so one
                // round's edits never overlay another's.
                setHole(null)
                draftsRef.current = {}
                ctpRef.current = {}
                draftsRoundRef.current = null
                setDrafts({})
                setCtpDrafts({})
              }}
              className={`tap rounded-md border px-1 py-2 text-[0.78rem] leading-tight ${
                r.roundNumber === roundNumber
                  ? 'border-gold bg-gold/15 text-paper'
                  : 'border-hair text-paper-dim'
              }`}
            >
              <span className="block font-semibold">R{r.roundNumber}</span>
              <span className="block truncate text-[0.75rem] text-paper-faint">
                {courseShortName(r.courseName)}
              </span>
            </button>
          ))}
        </div>
      ) : null}

      {/* Pre-flight: without a round_players row a device cannot compute strokes received,
          so it cannot score that player at all — offline least of all. Loud, not subtle. */}
      {vm.missingRoundPlayers.length > 0 ? (
        <p className="mt-4 rounded-md border border-gold/40 bg-gold/10 p-3 text-[0.85rem] leading-relaxed text-paper">
          <strong>No tee or handicap set</strong> for {vm.missingRoundPlayers.join(', ')}. They
          can’t be scored in this round until that’s done in{' '}
          <Link to="/admin" className="underline underline-offset-2">
            admin
          </Link>
          .
        </p>
      ) : null}

      {/* The Round 4 hard block. Not a dismissible banner — a genuine stop, with the list
          of what's missing and where to go fix it. */}
      {vm.blocked?.reason === 'course_card_incomplete' ? (
        <section className="mt-5 rounded-lg border border-hair bg-ground-2 p-5">
          <span className="eyebrow block">Blocked</span>
          <h2 className="mt-2 font-display text-2xl text-paper">
            {vm.course.name}’s scorecard isn’t entered yet
          </h2>
          <p className="mt-2 text-[0.9rem] leading-relaxed text-paper-dim">
            Scoring stays off until the card is complete and validated. Still missing:
          </p>
          <ul className="mt-3 space-y-1 text-[0.88rem] text-paper">
            {vm.blocked.issues.map((issue) => (
              <li key={issue}>· {issue}</li>
            ))}
          </ul>
          <Link
            to="/admin"
            className="tap mt-4 inline-flex items-center rounded-md border border-gold px-4 py-2 text-[0.9rem] font-semibold text-gold"
          >
            Open the course editor
          </Link>
        </section>
      ) : null}

      {vm.blocked?.reason === 'round_closed' ? (
        <p className="mt-5 rounded-md border border-hair bg-ground-2 p-4 text-[0.9rem] text-paper-dim">
          Round {vm.round.round_number} is {vm.round.status === 'abandoned' ? 'abandoned' : 'final'} —
          scoring is closed and its winner is settled. To correct a hole, reopen the round from{' '}
          <Link to="/admin" className="underline underline-offset-2">
            admin
          </Link>
          , fix it, then finalize again.
        </p>
      ) : null}

      {vm.blocked?.reason === 'round_upcoming' ? (
        <p className="mt-5 rounded-md border border-hair bg-ground-2 p-4 text-[0.9rem] text-paper-dim">
          Round {vm.round.round_number} hasn’t started. Start it from{' '}
          <Link to="/admin" className="underline underline-offset-2">
            admin
          </Link>{' '}
          when you’re on the first tee.
        </p>
      ) : null}

      {canEdit && vm.hole ? (
        <>
          {/* Hole header */}
          <div className="mt-3 flex items-center justify-between gap-2 border-y border-hair py-3 short:py-1.5">
            <button
              type="button"
              aria-label="Previous hole"
              disabled={hole === 1}
              onClick={() => setHole((h) => Math.max(1, (h ?? 1) - 1))}
              className="tap rounded-md border border-hair-strong px-4 text-xl text-paper disabled:opacity-30"
            >
              ‹
            </button>

            <button
              type="button"
              onClick={() => setPickerOpen((o) => !o)}
              className="tap flex-1 text-center"
              aria-expanded={pickerOpen}
            >
              <span className="block font-display text-2xl text-paper tnum">Hole {hole}</span>
              <span className="block text-[0.78rem] text-paper-faint tnum">
                Par {vm.hole.par} · S.I. {vm.hole.strokeIndex}
                {vm.hole.yardage !== null ? ` · ${vm.hole.yardage} yds` : ''}
                {vm.hole.teeName ? ` (${vm.hole.teeName})` : ''}
              </span>
            </button>

            <button
              type="button"
              aria-label="Next hole"
              disabled={hole === 18}
              onClick={() => setHole((h) => Math.min(18, (h ?? 1) + 1))}
              className="tap rounded-md border border-hair-strong px-4 text-xl text-paper disabled:opacity-30"
            >
              ›
            </button>
          </div>

          {pickerOpen ? (
            <div className="mt-3 grid grid-cols-6 gap-2">
              {Array.from({ length: 18 }, (_, i) => i + 1).map((n) => (
                <button
                  key={n}
                  type="button"
                  onClick={() => {
                    setHole(n)
                    setPickerOpen(false)
                  }}
                  className={`tap rounded-md border text-[0.9rem] tnum ${
                    n === hole
                      ? 'border-gold bg-gold/15 text-paper'
                      : dirtyHoles.includes(n)
                        ? // Unsaved holes are called out, since nothing auto-saves.
                          'border-gold/60 text-gold-bright'
                        : vm.holesWithEntries.includes(n)
                          ? 'border-hair-strong text-paper'
                          : 'border-hair text-paper-faint'
                  }`}
                >
                  {n}
                </button>
              ))}
            </div>
          ) : null}

          {/* Players */}
          <div className="mt-2">
            {vm.players.map((p) => (
              <PlayerEntryRow
                key={p.playerId}
                player={p}
                par={vm.hole!.par}
                unsaved={holeDrafts[p.playerId] !== undefined}
                onStep={(delta) => step(p.playerId, delta, p.gross ?? vm.hole!.par)}
                onTogglePickedUp={() => togglePickedUp(p.playerId, p.pickedUp)}
              />
            ))}
          </div>

          {/* Closest to pin — only on the par 3s, scored in the same flow as the hole and
              saved by the same tap. Reported on the round page and recap; entered here. */}
          {ctpEligible ? (
            <div className="mt-3 rounded-lg border border-hair bg-ground-2 p-3 short:mt-2 short:p-2">
              <div className="flex items-baseline justify-between">
                <span className="eyebrow">Closest to pin</span>
                <span className="text-[0.72rem] text-paper-faint">par or better to claim</span>
              </div>
              {/* One row, first names: a second row of buttons pushed Save off a phone screen.
                  An over-par player is struck through and can't be tapped. */}
              <div
                className="mt-3 grid gap-2 short:mt-2"
                style={{ gridTemplateColumns: `repeat(${playing.length + 1}, minmax(0, 1fr))` }}
              >
                {playing.map((p) => {
                  const sel = ctpCurrent === p.playerId
                  const canClaim = canClaimCtp(p, vm.hole!.par)
                  return (
                    <button
                      key={p.playerId}
                      type="button"
                      aria-pressed={sel}
                      disabled={!canClaim && !sel}
                      onClick={() => setCtpDraft(p.playerId)}
                      aria-label={canClaim ? p.name : `${p.name}, over par`}
                      className={`tap truncate rounded-md border px-1 text-[0.85rem] leading-tight ${
                        sel && !canClaim
                          ? 'border-gold-bright text-gold-bright font-semibold line-through'
                          : sel
                            ? 'border-gold bg-gold-fill text-paper font-semibold'
                            : canClaim
                              ? 'border-hair-strong text-paper'
                              : 'border-hair text-paper-faint line-through'
                      }`}
                    >
                      {p.name.split(/\s+/)[0]}
                    </button>
                  )
                })}
                <button
                  type="button"
                  aria-pressed={ctpCurrent === null}
                  onClick={() => setCtpDraft(null)}
                  className={`tap rounded-md border px-1 text-[0.85rem] leading-tight ${
                    ctpCurrent === null
                      ? 'border-gold bg-gold-fill text-paper font-semibold'
                      : 'border-hair-strong text-paper-dim'
                  }`}
                >
                  No winner
                </button>
              </div>
            </div>
          ) : null}

          {/* Save. Nothing reaches the database without this tap — which is also what keeps
              a defaulted par from being recorded just by paging past a hole. Pinned just above
              the tab bar while it would otherwise be below the fold (four rows plus the CTP
              picker don't fit most phones), then rests in place once scrolled to. */}
          <div
            className="sticky z-10 -mx-5 mt-5 border-t border-hair bg-ground/95 px-5 pt-3 pb-1 backdrop-blur-sm short:mt-3 short:pt-2"
            style={{ bottom: 'var(--tabbar-h, 0px)' }}
          >
            <div className="flex gap-2">
              <button
                type="button"
                disabled={!dirty || !allEntered || ctpBlocked || write.status === 'saving'}
                onClick={() => void saveHole()}
                className="tap min-w-0 flex-1 rounded-md bg-gold-fill px-4 py-3 font-semibold text-paper disabled:bg-transparent disabled:text-paper-faint disabled:outline disabled:outline-1 disabled:outline-hair"
              >
                {write.status === 'saving'
                  ? 'Saving…'
                  : !dirty
                    ? justSaved === hole
                      ? 'Saved'
                      : 'No changes'
                    : !allEntered
                      ? `All ${playing.length} scores needed`
                      : ctpBlocked
                        ? 'Change closest to pin'
                        : `Save hole ${hole}`}
              </button>
              {/* The eraser. Only while this hole has something unsaved: one tap puts it back
                  to what is saved, so a stray tap on the wrong hole doesn't sit there nagging. */}
              {dirty && write.status !== 'saving' ? (
                <button
                  type="button"
                  onClick={discardHole}
                  aria-label={`Discard unsaved changes on hole ${hole}`}
                  className="tap shrink-0 rounded-md border border-hair-strong px-4 text-[0.9rem] text-paper-dim"
                >
                  Discard
                </button>
              ) : null}
            </div>

            <div className="mt-2 min-h-[1.25rem] text-[0.82rem] tnum" aria-live="polite">
              {write.status === 'error' ? (
                <span className="text-gold-bright">{write.message}</span>
              ) : write.status === 'superseded' ? (
                // Another phone's newer value won — the screen shows it now; say so.
                <span className="text-gold-bright">{write.message}</span>
              ) : dirty && !allEntered ? (
                // The hole can't be saved until the whole group is in — say who's left.
                <span className="text-gold-bright">
                  Enter every score to save — still need {stillNeed.join(', ')}.
                </span>
              ) : dirty && ctpBlocked ? (
                <span className="text-gold-bright">
                  {ctpPick!.name} is over par here, so can’t take the CTP. Pick someone else or No
                  winner.
                </span>
              ) : savedToast !== null ? (
                // Announces the save on the hole the screen has just moved to. Brief, and
                // ahead of the standing "unsaved on N holes" line, which returns after it.
                <span className="flex items-center gap-2 rounded-md bg-olive-deep px-3.5 py-2 text-[1rem] font-bold text-ground-2">
                  <span aria-hidden>✓</span> Hole {savedToast} saved
                  <span className="ml-auto text-[0.85rem] font-medium opacity-90">
                    {online ? 'on this phone · syncing' : 'on this phone · syncs when online'}
                  </span>
                </span>
              ) : dirtyHoles.length > 1 ? (
                <span className="text-gold-bright">
                  Unsaved on {dirtyHoles.length} holes: {dirtyHoles.join(', ')}
                </span>
              ) : write.status === 'queued' && pendingHoles.length > 0 ? (
                // Recorded, not lost — the calm colour is the point.
                <span className="text-paper-dim">
                  {write.message} ({pendingHoles.length} hole
                  {pendingHoles.length === 1 ? '' : 's'} waiting)
                </span>
              ) : null}
            </div>
          </div>

          {/* Footer: where the round stands */}
          <div className="mt-6 border-t border-hair pt-4">
            <span className="eyebrow block">Round {vm.round.round_number} so far</span>
            <ul className="mt-2 space-y-1">
              {vm.standing.map((s, i) => {
                const isLeader = i === 0 && s.thru > 0
                return (
                  <li
                    key={s.name}
                    className={`flex justify-between text-[0.9rem] text-paper ${
                      isLeader ? 'leader-row py-0.5' : ''
                    }`}
                  >
                    <span>{s.name}</span>
                    <span className={`tnum ${isLeader ? 'text-gold-bright font-semibold' : 'text-paper-dim'}`}>
                      {s.points} pts · thru {s.thru}
                    </span>
                  </li>
                )
              })}
            </ul>
          </div>
        </>
      ) : null}
    </Page>
  )
}
