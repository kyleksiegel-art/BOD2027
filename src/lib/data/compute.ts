// Pure assembly: raw Dexie rows in, view models out. No React, no Dexie, no network here —
// so it is trivially testable and identical online or off. Every derived number (net,
// points, standings, projection, the handicap worksheet) comes from src/lib/scoring; this
// module only shapes inputs and orders outputs. It never recomputes scoring math inline.
import {
  DEFAULT_POINTS_TABLE,
  computeHandicap,
  allocateStrokes,
  computePlayerRound,
  computeProjection,
  computeStandings,
  standingsThroughRound,
  resolveStrokesReceived,
  tallyHolesWon,
  compareOverall,
  compareCountback,
  compareStrokeIndexCountback,
  strokeIndexOrder,
  compareBestRounds,
  DEFAULT_COUNTBACK_ROUND_ORDER,
  allocateEvenCents,
} from '@/lib/scoring'
import type {
  HoleInfo,
  HoleScore,
  HoleResult,
  HandicapResult,
  PointsTable,
  PlayerChampionship,
  RoundPointsEntry,
  StandingRow,
  HoleNetCell,
  CountbackRound,
  OverallTiebreakContext,
} from '@/lib/scoring'
import type {
  PlayerRow,
  CourseRow,
  TeeRow,
  HoleRow,
  HoleYardageRow,
  RoundRow,
  RoundPlayerRow,
  ScoreRow,
  CtpResultRow,
  SettingRow,
  ItineraryItemRow,
  LodgingRow,
  LodgingAssignmentRow,
  ItinCategory,
} from './types'
import { currentLiveRoundNumber } from './currentRound'
import { formatDay, formatDayLong, formatTeeTime, etDateString, courseWithArticle, ordinalOf } from '@/lib/format'

// ── Shared lookups ───────────────────────────────────────────────────────────
export interface Db {
  players: PlayerRow[]
  courses: CourseRow[]
  tees: TeeRow[]
  holes: HoleRow[]
  hole_yardages: HoleYardageRow[]
  rounds: RoundRow[]
  round_players: RoundPlayerRow[]
  scores: ScoreRow[]
  ctp_results: CtpResultRow[]
  settings: SettingRow[]
  // Info reference tables (Phase 8). Optional so the many scoring-only test fixtures that
  // predate them still satisfy Db; the build functions treat an absent table as empty.
  itinerary_items?: ItineraryItemRow[]
  lodging?: LodgingRow[]
  lodging_assignments?: LodgingAssignmentRow[]
}

export function pointsTableOf(settings: SettingRow[]): PointsTable {
  const row = settings.find((s) => s.key === 'points_table')
  if (!row || typeof row.value !== 'object' || row.value === null) return DEFAULT_POINTS_TABLE
  return { ...DEFAULT_POINTS_TABLE, ...(row.value as Partial<PointsTable>) }
}

/** The 18 HoleInfo for a course, or null when the card is not fully published (Bone Valley). */
export function holeInfosOf(courseId: string, holes: HoleRow[]): HoleInfo[] | null {
  const rows = holes
    .filter((h) => h.course_id === courseId)
    .sort((a, b) => a.hole_number - b.hole_number)
  if (rows.length !== 18) return null
  const infos: HoleInfo[] = []
  for (const r of rows) {
    if (r.par === null || r.stroke_index === null) return null
    infos.push({ holeNumber: r.hole_number, par: r.par, strokeIndex: r.stroke_index })
  }
  return infos
}

function scoreMap(scores: ScoreRow[], roundId: string, playerId: string): Map<number, HoleScore> {
  const m = new Map<number, HoleScore>()
  for (const s of scores) {
    if (s.round_id !== roundId || s.player_id !== playerId) continue
    m.set(s.hole_number, {
      holeNumber: s.hole_number,
      grossStrokes: s.gross_strokes,
      pickedUp: s.picked_up,
    })
  }
  return m
}

// ── Per-round view model ─────────────────────────────────────────────────────
export interface Worksheet {
  result: HandicapResult
  overrideApplied: boolean
  strokesReceivedFinal: number // strokes actually allocated: own strokes minus the field low
  ownStrokes: number // this player's own strokes (post cap/override), before the low subtraction
  fieldLowest: number // the round field's lowest strokes, subtracted from everyone (low = scratch)
}

export interface PlayerRoundVM {
  playerId: string
  name: string
  sortOrder: number
  status: 'playing' | 'did_not_play'
  teeName: string
  worksheet: Worksheet | null
  holeResults: HoleResult[] // within the counted window; empty for DNP
  totalPoints: number
  thru: number
  projection: number | null // live projected round points; null when not applicable
}

export interface RoundDetailVM {
  round: RoundRow
  course: CourseRow
  holes: HoleInfo[] | null // null when the card is a placeholder (Bone Valley)
  holesCounted: number // effective cutoff (18 when full)
  isShortened: boolean
  players: PlayerRoundVM[] // scorecard-column order (by player sort_order)
  leaderboard: PlayerRoundVM[] // ranked by this round's points (playing only), desc
  parByHole: Map<number, number>
}

export function buildRoundDetail(roundNumber: number, dbData: Db): RoundDetailVM | null {
  const round = dbData.rounds.find((r) => r.round_number === roundNumber)
  if (!round) return null
  const course = dbData.courses.find((c) => c.id === round.course_id)
  if (!course) return null

  const table = pointsTableOf(dbData.settings)
  const holes = holeInfosOf(course.id, dbData.holes)
  const cutoff = round.holes_counted ?? 18
  const parByHole = new Map<number, number>()
  if (holes) for (const h of holes) parByHole.set(h.holeNumber, h.par)

  const rps = dbData.round_players.filter((rp) => rp.round_id === round.id)
  const playersById = new Map(dbData.players.map((p) => [p.id, p]))
  const teesById = new Map(dbData.tees.map((t) => [t.id, t]))

  // Pass 1 — each player's OWN strokes received. The handicap index is read LIVE from the
  // player (not a per-round snapshot): editing a player's index applies everywhere at once,
  // which is the whole point of the simplified Players/Rounds screens. Allowance and cap are
  // still the values captured on the round_players row. `rp.index_used` remains only as the
  // fallback when a player row is somehow missing.
  const prelim = rps.map((rp) => {
    const player = playersById.get(rp.player_id)
    const tee = teesById.get(rp.tee_id) as TeeRow | undefined
    let result: HandicapResult | null = null
    let ownStrokes = rp.strokes_received
    let overrideApplied = false
    if (tee) {
      result = computeHandicap({
        index: player?.handicap_index ?? rp.index_used,
        rating: tee.rating,
        slope: tee.slope,
        par: tee.par,
        allowancePct: rp.allowance_used,
        cap: rp.cap_used,
      })
      const resolved = resolveStrokesReceived(result.strokesReceived, rp.manual_override)
      ownStrokes = resolved.value
      overrideApplied = resolved.overrideApplied
    }
    return { rp, player, tee, result, ownStrokes, overrideApplied }
  })

  // This trip plays off the low handicap: the field's lowest strokes is scratch and everyone
  // else receives only the difference (Kyle 2026-08-22 — see decisions.md §"Play off the low
  // handicap"). Computed over PLAYING players only; DNP takes no strokes and doesn't set the
  // floor. Applied here, at the one round-level allocation, so points/standings/money agree.
  const playingStrokes = prelim.filter((x) => x.rp.status === 'playing').map((x) => x.ownStrokes)
  const fieldLowest = playingStrokes.length > 0 ? Math.min(...playingStrokes) : 0

  const players: PlayerRoundVM[] = prelim.map(({ rp, player, tee, result, ownStrokes, overrideApplied }) => {
    const name = player?.name ?? 'Unknown'
    const sortOrder = player?.sort_order ?? 999
    const playedOff = Math.max(0, ownStrokes - fieldLowest)
    const worksheet: Worksheet | null = result
      ? { result, overrideApplied, strokesReceivedFinal: playedOff, ownStrokes, fieldLowest }
      : null

    if (!holes || rp.status === 'did_not_play') {
      return {
        playerId: rp.player_id,
        name,
        sortOrder,
        status: rp.status,
        teeName: tee?.name ?? '—',
        worksheet,
        holeResults: [],
        totalPoints: 0,
        thru: 0,
        projection: null,
      }
    }

    const alloc = allocateStrokes(playedOff, holes)
    const scores = scoreMap(dbData.scores, round.id, rp.player_id)
    const rr = computePlayerRound({
      holes,
      scores,
      strokesByHole: alloc,
      status: 'playing',
      pointsTable: table,
      holesCounted: round.holes_counted,
    })
    const projection =
      round.status === 'in_progress'
        ? computeProjection(rr.totalPoints, rr.holesCompleted, 'playing')
        : null

    return {
      playerId: rp.player_id,
      name,
      sortOrder,
      status: 'playing',
      teeName: tee?.name ?? '—',
      worksheet,
      holeResults: rr.holeResults,
      totalPoints: rr.totalPoints,
      thru: rr.holesCompleted,
      projection,
    }
  })

  players.sort((a, b) => a.sortOrder - b.sortOrder)
  const leaderboard = players
    .filter((p) => p.status === 'playing')
    .slice()
    .sort((a, b) => b.totalPoints - a.totalPoints || a.sortOrder - b.sortOrder)

  return {
    round,
    course,
    holes,
    holesCounted: cutoff,
    isShortened: round.holes_counted !== null && round.holes_counted < 18,
    players,
    leaderboard,
    parByHole,
  }
}

// ── Round winner ─────────────────────────────────────────────────────────────
/**
 * Who wins THIS round: top points, a tie broken by a countback on this round, hardest hole
 * to easiest (stroke index 1 first; more points on the first hole that differs wins — Kyle,
 * 2026-12-11), and only a tie the countback cannot split is shared. This is the ONE place
 * that rule lives: the Money page pays off it and the recap card names its winner from it, so the two can never disagree (audit F-010 — the
 * recap used to name everyone tied on points while Money paid the countback winner).
 */
export function resolveRoundWinnerIds(detail: RoundDetailVM): { ids: string[]; onCountback: boolean } {
  if (!detail.holes) return { ids: [], onCountback: false }
  const lb = detail.leaderboard
  if (lb.length === 0 || lb[0].totalPoints <= 0) return { ids: [], onCountback: false }
  const top = lb[0].totalPoints
  const tied = lb.filter((p) => p.totalPoints === top).map((p) => p.playerId)
  if (tied.length <= 1) return { ids: tied, onCountback: false }

  const pointsByPlayerHole = new Map<string, Map<number, number>>()
  for (const p of lb) {
    const m = new Map<number, number>()
    for (const hr of p.holeResults) m.set(hr.holeNumber, hr.points ?? 0)
    pointsByPlayerHole.set(p.playerId, m)
  }
  const holeOrder = strokeIndexOrder(detail.holes, detail.holesCounted)
  const cmp = (a: string, b: string): number =>
    compareStrokeIndexCountback(pointsByPlayerHole.get(a)!, pointsByPlayerHole.get(b)!, holeOrder)
  const order = [...tied].sort(cmp)
  const winner = order[0]
  const ids = order.filter((id) => id === winner || cmp(winner, id) === 0)
  return { ids, onCountback: ids.length < tied.length }
}

/**
 * What each round's winner is paid, by round number. An abandoned round pays nobody, and its
 * share is spread evenly over the rounds that do count (brief §Money: "an abandoned round's
 * share redistributes evenly across the remaining counting rounds"); left where it was, the
 * payouts would never add up to the buy-ins and nothing could be settled. Only money the pot
 * actually holds moves, so a misconfigured amount is still flagged rather than papered over.
 */
export function roundPurses(dbData: Pick<Db, 'rounds' | 'settings' | 'players'>): Map<number, number> {
  const a = settingValue<{
    buy_in_per_player_cents?: number
    champ_first_cents?: number
    champ_second_cents?: number
    round_winner_cents?: number
  }>(dbData.settings, 'purse_amounts', {})
  const each = a.round_winner_cents ?? 0
  const rounds = dbData.rounds.slice().sort((x, y) => x.round_number - y.round_number)
  const counting = rounds.filter((r) => r.status !== 'abandoned')
  const out = new Map<number, number>(rounds.map((r) => [r.round_number, r.status === 'abandoned' ? 0 : each]))
  const lost = rounds.length - counting.length
  if (lost === 0 || counting.length === 0) return out
  const pot = (a.buy_in_per_player_cents ?? 0) * dbData.players.length
  const unspent = pot - (a.champ_first_cents ?? 0) - (a.champ_second_cents ?? 0) - each * counting.length
  const share = Math.max(0, Math.min(unspent, each * lost))
  const parts = allocateEvenCents(share, counting.length)
  counting.forEach((r, i) => out.set(r.round_number, each + (parts[i] ?? 0)))
  return out
}

// ── Championship standings ───────────────────────────────────────────────────
/** A player's state in the round currently in progress. Null when no round is live. */
export interface StandingLive {
  status: 'playing' | 'did_not_play'
  todayPoints: number // this round's Stableford points so far (0 for a DNP / not-yet-started)
  thru: number // holes completed in the live round (0 = not started)
  complete: boolean // through the round's counted window
}

export interface StandingVM extends StandingRow {
  name: string
  sortOrder: number
  byRound: RoundPointsEntry[] // per-round points, aligned to StandingsVM.roundColumns
  live: StandingLive | null // the in-progress round, per player; null when nothing is live
  tie: boolean // shares its position with another player (a genuinely unbreakable tie) → render "T{position}"
}

export interface RoundColumn {
  roundNumber: number
  status: RoundRow['status']
  counts: boolean
}

export function buildChampionships(
  dbData: Db,
  prebuiltDetails?: Map<number, RoundDetailVM | null>,
): PlayerChampionship[] {
  const rounds = dbData.rounds.slice().sort((a, b) => a.round_number - b.round_number)
  // Build each round once and read points from it, so the cumulative board uses the SAME
  // low-handicap allocation as the round screen and the money page (one source of truth).
  // buildStandings passes its already-built details so we don't build them twice.
  const detailByRound = prebuiltDetails ?? new Map<number, RoundDetailVM | null>()
  if (!prebuiltDetails) {
    for (const round of rounds) detailByRound.set(round.round_number, buildRoundDetail(round.round_number, dbData))
  }

  return dbData.players
    .slice()
    .sort((a, b) => a.sort_order - b.sort_order)
    .map((p) => {
      const byRound: RoundPointsEntry[] = rounds.map((round) => {
        const detail = detailByRound.get(round.round_number) ?? null
        const pr = detail?.players.find((x) => x.playerId === p.id)
        return {
          roundNumber: round.round_number,
          status: round.status,
          points: pr && pr.status === 'playing' ? pr.totalPoints : 0,
          // The overall board is INCLUSIVE of the round in play: the live `in_progress`
          // round's points count toward the cumulative total as they currently stand
          // (Kyle, Phase 4 feedback — overrides the Phase 3 "final only" default). Nothing
          // jumps when it finalizes; the points were already there. Upcoming/abandoned never
          // count.
          counts: round.status === 'final' || round.status === 'in_progress',
        }
      })
      return { playerId: p.id, byRound }
    })
}

/** Summary of the round currently in progress — drives the "Round N live" status line. */
export interface StandingsLiveRound {
  roundNumber: number
  courseName: string
  holesCounted: number
  thruMin: number // fewest holes completed among players who have started
  thruMax: number // most holes completed among playing players (the leading edge)
  started: boolean // at least one playing player has a hole in
  allComplete: boolean // every playing player is through the counted window
}

export interface StandingsVM {
  rows: StandingVM[]
  roundColumns: RoundColumn[] // every round, in order, for the breakdown matrix
  countingRoundNumbers: number[] // rounds that feed the total (final + the live round)
  liveRoundNumbers: number[] // in_progress rounds included provisionally
  hasCountingRound: boolean
  liveRound: StandingsLiveRound | null // the in-progress round, for the status line; null when none
  /** How the leader (or a level top pair) was decided, when points alone didn't — e.g.
   *  "Kyle leads on holes won (4–2)". Null when 1st is clear on points or genuinely shared. */
  tiebreakNote: string | null
}

/**
 * The overall-championship tiebreak, assembled once from a set of round details. Extracted so
 * buildStandings and the round report break a tie on identical numbers (report used to rank the
 * week on raw points and name the wrong leader — audit F-011). Built over the given counting
 * rounds only; pass the rounds ≤ N to ask "who leads the week through round N".
 */
export function buildOverallTiebreak(
  champs: PlayerChampionship[],
  detailByRound: Map<number, RoundDetailVM | null>,
  countingRoundNumbers: number[],
): { breakTie: (a: string, b: string) => number; ctx: OverallTiebreakContext } {
  const counting = new Set(countingRoundNumbers)
  const roundPointsById = new Map<string, readonly number[]>(
    champs.map((c) => [c.playerId, c.byRound.filter((r) => r.counts && counting.has(r.roundNumber)).map((r) => r.points)]),
  )
  const holeCells: HoleNetCell[][] = []
  const cbRounds = new Map<number, CountbackRound>()
  for (const rn of countingRoundNumbers) {
    const d = detailByRound.get(rn)
    if (!d) continue
    const playing = d.players.filter((p) => p.status === 'playing')
    if (d.holes) {
      for (let holeNo = 1; holeNo <= d.holesCounted; holeNo++) {
        holeCells.push(
          playing.map((p) => {
            const hr = p.holeResults.find((h) => h.holeNumber === holeNo)
            return { playerId: p.playerId, net: hr?.net ?? null, completed: hr?.completed ?? false }
          }),
        )
      }
    }
    const pointsByPlayerHole = new Map<string, Map<number, number>>()
    for (const p of playing) {
      const m = new Map<number, number>()
      for (const hr of p.holeResults) m.set(hr.holeNumber, hr.points ?? 0)
      pointsByPlayerHole.set(p.playerId, m)
    }
    cbRounds.set(rn, { roundNumber: rn, status: d.round.status, holesCounted: d.holesCounted, pointsByPlayerHole })
  }
  const ctx: OverallTiebreakContext = {
    roundPointsById,
    holesWonById: tallyHolesWon(holeCells),
    countback: { rounds: cbRounds, roundOrder: DEFAULT_COUNTBACK_ROUND_ORDER },
  }
  return { breakTie: (a, b) => compareOverall(a, b, ctx), ctx }
}

/**
 * How a two-player overall tie was decided, in plain words, so the standings can say which
 * tiebreaker was applied and on which holes (brief: "Always show which tiebreaker was applied").
 * `a` is assumed to rank ahead of `b`. Null when they are genuinely level after every stage.
 */
export function explainOverallTiebreak(
  a: string,
  b: string,
  ctx: OverallTiebreakContext,
): string | null {
  if (compareBestRounds(ctx.roundPointsById.get(a) ?? [], ctx.roundPointsById.get(b) ?? []) !== 0) {
    return 'best single round'
  }
  const ha = ctx.holesWonById.get(a) ?? 0
  const hb = ctx.holesWonById.get(b) ?? 0
  if (ha !== hb) return `holes won ${ha}–${hb}`
  const cb = compareCountback(a, b, ctx.countback)
  if (cb.cmp !== 0 && cb.roundNumber !== null && cb.holes) {
    const lo = cb.holes[0]
    const hi = cb.holes[cb.holes.length - 1]
    const window = lo === hi ? `hole ${hi}` : `holes ${lo}–${hi}`
    return `countback, R${cb.roundNumber} ${window}`
  }
  return null
}

export function buildStandings(dbData: Db): StandingsVM {
  const counts = (s: RoundRow['status']) => s === 'final' || s === 'in_progress'

  const orderedRounds = dbData.rounds.slice().sort((a, b) => a.round_number - b.round_number)

  // Build every round's detail once; reuse it for the totals AND the tiebreak chain.
  const detailByRound = new Map<number, RoundDetailVM | null>()
  for (const r of orderedRounds) detailByRound.set(r.round_number, buildRoundDetail(r.round_number, dbData))

  const champs = buildChampionships(dbData, detailByRound)
  const byRoundByPlayer = new Map(champs.map((c) => [c.playerId, c.byRound]))
  const nameById = new Map(dbData.players.map((p) => [p.id, p]))

  const roundColumns: RoundColumn[] = orderedRounds.map((r) => ({
    roundNumber: r.round_number,
    status: r.status,
    counts: counts(r.status),
  }))

  const countingRoundNumbers = orderedRounds.filter((r) => counts(r.status)).map((r) => r.round_number)
  const liveRoundNumbers = orderedRounds
    .filter((r) => r.status === 'in_progress')
    .map((r) => r.round_number)

  // The overall tiebreak — best single round → holes won → countback — built over the SAME
  // details used for the totals, so a tie breaks on exactly the numbers shown on the board.
  const { breakTie, ctx: tbCtx } = buildOverallTiebreak(champs, detailByRound, countingRoundNumbers)

  // Position change is movement between the two most recent counting rounds.
  let previousPositions: Map<string, number> | undefined
  if (countingRoundNumbers.length >= 2) {
    const prevThrough = countingRoundNumbers[countingRoundNumbers.length - 2]
    // On the real tiebreak chain, over the rounds up to that point: ranked on raw points, two
    // players level after the last round both showed as 1st and an arrow appeared from nowhere.
    const prevTie = buildOverallTiebreak(champs, detailByRound, countingRoundNumbers.slice(0, -1)).breakTie
    const prev = standingsThroughRound(champs, prevThrough, prevTie)
    previousPositions = new Map(prev.map((r) => [r.playerId, r.position]))
  }

  // ── Live round context: per-player "today" points + thru, and the round summary ──
  // The latest in-progress round is "the round in play" (currentRound.ts). Its per-player figures
  // come straight from the detail already built above — no re-scoring — so the standings
  // row and the round screen never disagree.
  const liveRoundNumber = currentLiveRoundNumber(orderedRounds)
  const liveDetail = liveRoundNumber !== null ? detailByRound.get(liveRoundNumber) ?? null : null
  const liveByPlayer = new Map<string, PlayerRoundVM>()
  let liveRound: StandingsLiveRound | null = null
  if (liveDetail) {
    for (const pr of liveDetail.players) liveByPlayer.set(pr.playerId, pr)
    const playing = liveDetail.players.filter((p) => p.status === 'playing')
    const started = playing.filter((p) => p.thru > 0)
    liveRound = {
      roundNumber: liveDetail.round.round_number,
      courseName: liveDetail.course.name,
      holesCounted: liveDetail.holesCounted,
      thruMin: started.length > 0 ? Math.min(...started.map((p) => p.thru)) : 0,
      thruMax: playing.length > 0 ? Math.max(...playing.map((p) => p.thru)) : 0,
      started: started.length > 0,
      allComplete: roundScoresIn(liveDetail),
    }
  }

  const ranked = computeStandings(champs, previousPositions, breakTie)
  // A position shared by more than one player is a genuinely unbreakable tie — competition
  // ranking only merges positions the tiebreak returned 0 for.
  const positionCount = new Map<number, number>()
  for (const r of ranked) positionCount.set(r.position, (positionCount.get(r.position) ?? 0) + 1)

  const rows: StandingVM[] = ranked.map((r) => {
    const p = nameById.get(r.playerId)
    const pr = liveDetail ? liveByPlayer.get(r.playerId) : undefined
    const live: StandingLive | null = pr
      ? {
          status: pr.status,
          todayPoints: pr.totalPoints,
          thru: pr.thru,
          complete: pr.status === 'playing' && pr.thru >= liveDetail!.holesCounted,
        }
      : null
    return {
      ...r,
      name: p?.name ?? 'Unknown',
      sortOrder: p?.sort_order ?? 999,
      byRound: byRoundByPlayer.get(r.playerId) ?? [],
      live,
      tie: (positionCount.get(r.position) ?? 1) > 1,
    }
  })

  // The 1st-place note: only when the top two are level on points. Shared position → the
  // tiebreak couldn't separate them; otherwise say what did (holes won / countback / best round).
  let tiebreakNote: string | null = null
  if (ranked.length >= 2 && ranked[0].total === ranked[1].total) {
    const a = ranked[0]
    const b = ranked[1]
    const firstName = (id: string) => (nameById.get(id)?.name ?? 'Player').split(/\s+/)[0]
    if (a.position === b.position) {
      tiebreakNote = `${firstName(a.playerId)} and ${firstName(b.playerId)} are level after every tiebreaker.`
    } else {
      const how = explainOverallTiebreak(a.playerId, b.playerId, tbCtx)
      if (how) tiebreakNote = `${firstName(a.playerId)} leads on ${how}.`
    }
  }

  return {
    rows,
    roundColumns,
    countingRoundNumbers,
    liveRoundNumbers,
    hasCountingRound: countingRoundNumbers.length > 0,
    liveRound,
    tiebreakNote,
  }
}

// ── Rounds list ──────────────────────────────────────────────────────────────
/**
 * Every playing player is through the counted holes: "Scores in", the state between Live and
 * Final. One rule, so the badge, the standings line and the table can't disagree.
 */
export function roundScoresIn(detail: Pick<RoundDetailVM, 'players' | 'holesCounted'>): boolean {
  const playing = detail.players.filter((p) => p.status === 'playing')
  return playing.length > 0 && playing.every((p) => p.thru >= detail.holesCounted)
}

export interface RoundListItemVM {
  round: RoundRow
  course: CourseRow
  leaderName: string | null // current leader for in_progress/final rounds
  playerCount: number
  /** in_progress with every score entered — shown as "Scores in", not "Live". */
  scoresIn: boolean
}

export function buildRoundsList(dbData: Db): RoundListItemVM[] {
  const coursesById = new Map(dbData.courses.map((c) => [c.id, c]))
  return dbData.rounds
    .slice()
    .sort((a, b) => a.round_number - b.round_number)
    .map((round) => {
      const course = coursesById.get(round.course_id)!
      const detail =
        round.status === 'final' || round.status === 'in_progress'
          ? buildRoundDetail(round.round_number, dbData)
          : null
      // Name the winner/leader, not just leaderboard[0]: a finished round uses the round countback
      // (so a points tie names its actual winner), and a still-tied round names everyone at the
      // top rather than one arbitrary player (audit F-007).
      let leaderName: string | null = null
      if (detail && detail.leaderboard.length > 0 && detail.leaderboard[0].totalPoints > 0) {
        const nameById = new Map(detail.leaderboard.map((p) => [p.playerId, p.name]))
        let ids: string[]
        if (round.status === 'final' || roundScoresIn(detail)) {
          ids = resolveRoundWinnerIds(detail).ids
        } else {
          const top = detail.leaderboard[0].totalPoints
          ids = detail.leaderboard.filter((p) => p.totalPoints === top).map((p) => p.playerId)
        }
        leaderName =
          ids.length === 1
            ? (nameById.get(ids[0]) ?? null)
            : ids.map((id) => firstName(nameById.get(id) ?? 'Player')).join(' & ')
      }
      return {
        round,
        course,
        leaderName,
        scoresIn: round.status === 'in_progress' && detail !== null && roundScoresIn(detail),
        playerCount: dbData.round_players.filter((rp) => rp.round_id === round.id && rp.status === 'playing').length,
      }
    })
}

// ── Score entry ──────────────────────────────────────────────────────────────
export interface EnterPlayerVM {
  playerId: string
  name: string
  status: 'playing' | 'did_not_play'
  strokesOnHole: number // allocated to THIS hole; negative for a plus handicap
  gross: number | null
  pickedUp: boolean
  /** What is SAVED for this cell, ignoring any unsaved draft. Enter compares a draft against
   *  it so an edit that lands back on the saved value stops counting as unsaved. */
  storedGross: number | null
  storedPickedUp: boolean
  /** null when nothing has been entered — the difference between "0 points" and "blank". */
  points: number | null
  netToPar: number | null
  thru: number
  roundPoints: number
}

export interface EnterHoleVM {
  holeNumber: number
  par: number
  strokeIndex: number
  yardage: number | null
  teeName: string | null
  /** Par 3 within the counting holes — the only holes that carry a closest-to-pin. */
  ctpEligible: boolean
  /** Stored CTP for this hole: a winner id, null for "no winner", undefined if unentered. */
  ctpWinnerId: string | null | undefined
}

/**
 * Closest to pin needs par or better (gross) on the hole to claim it. A pick-up can't; a
 * player with no score yet still can, since the pick may come before the scores.
 */
export function canClaimCtp(player: Pick<EnterPlayerVM, 'gross' | 'pickedUp'>, par: number): boolean {
  if (player.pickedUp) return false
  return player.gross === null || player.gross <= par
}

export interface EnterVM {
  round: RoundRow
  course: CourseRow
  /**
   * Non-null means score entry is HARD blocked, with the specific reasons to show. The
   * server refuses these writes too (rpc_upsert_scores) — this is the humane half.
   */
  blocked: {
    reason: 'course_card_incomplete' | 'round_upcoming' | 'round_closed'
    issues: string[]
  } | null
  /** Players with no round_players row: they cannot be scored until one is created. */
  missingRoundPlayers: string[]
  hole: EnterHoleVM | null
  players: EnterPlayerVM[]
  /** This round's standing so far, best first — the Enter screen footer. */
  standing: { name: string; points: number; thru: number }[]
  /** Holes with at least one entered or picked-up cell, for the hole picker. */
  holesWithEntries: number[]
  /**
   * Where the group is: the first hole on which some playing player has no stored score
   * (a gross or a pick-up). 18 once every hole is complete. Computed from stored rows
   * only, not drafts — the Enter screen uses it to pick its opening hole, so that a phone
   * reopened on the 13th tee lands on 13, not 1.
   */
  firstOpenHole: number
}

/**
 * Everything a course card must satisfy before it can be scored, as a list of what is
 * still missing. Mirrors rpc_validate_and_publish_course's checks so the Enter screen can
 * say what is wrong instead of just refusing.
 */
export function courseCardIssues(courseId: string, dbData: Db): string[] {
  const issues: string[] = []
  const holes = dbData.holes
    .filter((h) => h.course_id === courseId)
    .sort((a, b) => a.hole_number - b.hole_number)

  if (holes.length !== 18) issues.push(`Only ${holes.length} of 18 holes exist`)

  const noPar = holes.filter((h) => h.par === null).length
  if (noPar > 0) issues.push(`Par is not set on ${noPar} hole${noPar === 1 ? '' : 's'}`)

  const noSi = holes.filter((h) => h.stroke_index === null).length
  if (noSi > 0) issues.push(`Stroke index is not set on ${noSi} hole${noSi === 1 ? '' : 's'}`)

  const sis = holes.map((h) => h.stroke_index).filter((n): n is number => n !== null)
  if (noSi === 0 && holes.length === 18 && new Set(sis).size !== 18) {
    issues.push('Stroke indexes are not a complete 1–18 set')
  }

  const holeIds = new Set(holes.map((h) => h.id))
  const tees = dbData.tees.filter((t) => t.course_id === courseId)
  if (tees.length === 0) issues.push('The course has no tees')
  for (const tee of tees) {
    const known = dbData.hole_yardages.filter(
      (y) => y.tee_id === tee.id && y.yardage !== null && holeIds.has(y.hole_id),
    ).length
    if (known < holes.length) issues.push(`${tee.name} tees are missing yardages`)
    // Publishing is what unblocks scoring, and a null slope silently falls back to 113 —
    // every player would get a quietly wrong stroke allocation. Mirrors the same check in
    // rpc_validate_and_publish_course.
    if (tee.rating === null || tee.slope === null) {
      issues.push(`${tee.name} tees have no course rating or slope`)
    }
  }

  return issues
}

/**
 * An un-acknowledged local edit, keyed by player id. The Enter screen holds these while a
 * debounced write is in flight so the steppers respond to a tap instantly instead of a
 * round-trip later (two fast taps must move a 4 to a 6, not to a 5).
 *
 * They are overlaid HERE, in the pure layer, rather than patched over the rendered
 * numbers: points, "thru" and the round standing then all derive from the draft through
 * the scoring engine, so an optimistic hole is arithmetically consistent with a saved one.
 */
export interface EnterDraft {
  grossStrokes: number | null
  pickedUp: boolean
}

function withDrafts(
  dbData: Db,
  roundId: string,
  holeNumber: number,
  drafts: Record<string, EnterDraft>,
): Db {
  const ids = Object.keys(drafts)
  if (ids.length === 0) return dbData
  const drafted = new Set(ids)
  const scores = dbData.scores.filter(
    (s) =>
      !(s.round_id === roundId && s.hole_number === holeNumber && drafted.has(s.player_id)),
  )
  for (const playerId of ids) {
    const d = drafts[playerId]
    scores.push({
      // Never persisted — this Db copy lives for one render.
      id: `draft:${roundId}:${playerId}:${holeNumber}`,
      round_id: roundId,
      player_id: playerId,
      hole_number: holeNumber,
      gross_strokes: d.grossStrokes,
      picked_up: d.pickedUp,
    })
  }
  return { ...dbData, scores }
}

export function buildEnterHole(
  roundNumber: number,
  holeNumber: number,
  rawDb: Db,
  drafts: Record<string, EnterDraft> = {},
): EnterVM | null {
  const round = rawDb.rounds.find((r) => r.round_number === roundNumber)
  if (!round) return null
  const course = rawDb.courses.find((c) => c.id === round.course_id)
  if (!course) return null

  const dbData = withDrafts(rawDb, round.id, holeNumber, drafts)

  // The Round 4 hard block. `data_is_placeholder` is the flag only
  // rpc_validate_and_publish_course may clear, so it is the honest gate; the issue list
  // is what to go fix.
  let blocked: EnterVM['blocked'] = null
  if (course.data_is_placeholder) {
    blocked = { reason: 'course_card_incomplete', issues: courseCardIssues(course.id, dbData) }
  } else if (round.status === 'upcoming') {
    blocked = { reason: 'round_upcoming', issues: [] }
  } else if (round.status === 'final' || round.status === 'abandoned') {
    // Closed to scoring once finalized (the server refuses too — rpc_upsert_scores
    // 'round_final'). A correction goes through admin → Reopen round, so the round's
    // winner and money cannot drift underneath a "Final" badge (audit F-009).
    blocked = { reason: 'round_closed', issues: [] }
  }

  const detail = buildRoundDetail(roundNumber, dbData)
  const rps = dbData.round_players.filter((rp) => rp.round_id === round.id)
  const havePlayer = new Set(rps.map((rp) => rp.player_id))
  const missingRoundPlayers = dbData.players
    .slice()
    .sort((a, b) => a.sort_order - b.sort_order)
    .filter((p) => !havePlayer.has(p.id))
    .map((p) => p.name)

  // Yardage is per tee, so it is only meaningful when the field shares one. When they
  // split tees the number would be a lie, so show none rather than an arbitrary tee's.
  let hole: EnterHoleVM | null = null
  const holeRow = dbData.holes.find(
    (h) => h.course_id === course.id && h.hole_number === holeNumber,
  )
  if (holeRow && holeRow.par !== null && holeRow.stroke_index !== null) {
    const teeIds = new Set(rps.filter((rp) => rp.status === 'playing').map((rp) => rp.tee_id))
    const soleTee = teeIds.size === 1 ? dbData.tees.find((t) => t.id === [...teeIds][0]) : undefined
    const yardage = soleTee
      ? (dbData.hole_yardages.find((y) => y.hole_id === holeRow.id && y.tee_id === soleTee.id)
          ?.yardage ?? null)
      : null
    const holesCounted = detail?.holesCounted ?? 18
    const ctpRow = dbData.ctp_results.find(
      (c) => c.round_id === round.id && c.hole_number === holeNumber,
    )
    hole = {
      holeNumber,
      par: holeRow.par,
      strokeIndex: holeRow.stroke_index,
      yardage,
      teeName: soleTee?.name ?? null,
      ctpEligible: holeRow.par === 3 && holeNumber <= holesCounted,
      ctpWinnerId: ctpRow ? ctpRow.player_id : undefined,
    }
  }

  const players: EnterPlayerVM[] = (detail?.players ?? []).map((p) => {
    const hr = p.holeResults.find((h) => h.holeNumber === holeNumber)
    const saved = rawDb.scores.find(
      (s) => s.round_id === round.id && s.player_id === p.playerId && s.hole_number === holeNumber,
    )
    return {
      playerId: p.playerId,
      name: p.name,
      status: p.status,
      strokesOnHole: hr?.strokesReceived ?? 0,
      gross: hr?.grossStrokes ?? null,
      pickedUp: hr?.pickedUp ?? false,
      storedGross: saved?.gross_strokes ?? null,
      storedPickedUp: saved?.picked_up ?? false,
      points: hr?.completed ? (hr.points ?? 0) : null,
      netToPar: hr?.netToPar ?? null,
      thru: p.thru,
      roundPoints: p.totalPoints,
    }
  })

  const entered = new Set<number>()
  for (const s of dbData.scores) {
    if (s.round_id !== round.id) continue
    if (s.gross_strokes !== null || s.picked_up) entered.add(s.hole_number)
  }

  // Stored rows only (rawDb): a hole is complete when every playing player has a cell on
  // it. DNP players are not waited for, matching the Save gate in Enter.
  const playingIds = rps.filter((rp) => rp.status === 'playing').map((rp) => rp.player_id)
  const storedCells = new Set<string>()
  for (const s of rawDb.scores) {
    if (s.round_id !== round.id) continue
    if (s.gross_strokes !== null || s.picked_up) storedCells.add(`${s.player_id}|${s.hole_number}`)
  }
  // No playing players means nothing to wait for on any hole; start at the 1st.
  let firstOpenHole = playingIds.length === 0 ? 1 : 18
  for (let h = 1; h <= 18; h++) {
    if (playingIds.some((id) => !storedCells.has(`${id}|${h}`))) {
      firstOpenHole = h
      break
    }
  }

  return {
    round,
    course,
    blocked,
    missingRoundPlayers,
    hole,
    players,
    standing: (detail?.leaderboard ?? []).map((p) => ({
      name: p.name,
      points: p.totalPoints,
      thru: p.thru,
    })),
    holesWithEntries: [...entered].sort((a, b) => a - b),
    firstOpenHole,
  }
}

// ── Admin (Phase 5B) ─────────────────────────────────────────────────────────
// /admin edits the rows every other screen derives from, so its view model is deliberately
// close to the raw tables — an editor that shows a prettified version of what it is about
// to overwrite is how you save the wrong thing. The only derived values here are the ones
// the admin needs in order to decide: what a card is still missing, what a handicap
// currently computes to, and who is short of holes before a round can be finalized.

export interface AdminCourseVM {
  course: CourseRow
  tees: TeeRow[]
  /** Always 18 entries, hole 1..18, even where no row exists yet (Bone Valley). */
  holes: { holeNumber: number; row: HoleRow | null }[]
  /** `${holeId}|${teeId}` -> yardage. Flat so React can compare it cheaply. */
  yardages: Record<string, number | null>
  /** Mirror of rpc_validate_and_publish_course's checks. Empty means publishable. */
  issues: string[]
}

export interface AdminParticipantVM {
  playerId: string
  name: string
  row: RoundPlayerRow | null
  /** Holes 1..18 with neither a gross score nor a picked-up flag. */
  missingHoles: number
  thru: number
}

export interface AdminRoundVM {
  round: RoundRow
  course: CourseRow
  tees: TeeRow[]
  participants: AdminParticipantVM[]
  /** Why this round cannot start yet, if it cannot. Mirrors rpc_start_round. */
  startIssues: string[]
}

export interface AdminSettingsVM {
  pointsTable: PointsTable
  allowance: number
  handicapCap: number
  purseMode: string
  purseWeights: { championship: number; roundWinners: number; ctp: number }
  purseAmounts: {
    buy_in_per_player_cents?: number
    champ_first_cents?: number
    champ_second_cents?: number
    round_winner_cents?: number
    fixed_cents?: Record<string, number> // legacy — no longer written
  }
  ctpCarryMode: string
  assignedIndexFootnote: string
}

export interface AdminLodgingVM {
  row: LodgingRow
  assignments: LodgingAssignmentRow[]
}

export interface AdminVM {
  players: PlayerRow[]
  courses: AdminCourseVM[]
  rounds: AdminRoundVM[]
  settings: AdminSettingsVM
  /** Raw itinerary rows, day then sort_order — the editor edits these in place. */
  itinerary: ItineraryItemRow[]
  lodging: AdminLodgingVM[]
}

function settingValue<T>(settings: SettingRow[], key: string, fallback: T): T {
  const row = settings.find((s) => s.key === key)
  return row === undefined || row.value === null ? fallback : (row.value as T)
}

export function buildAdmin(dbData: Db): AdminVM {
  const coursesById = new Map(dbData.courses.map((c) => [c.id, c]))
  const playersById = new Map(dbData.players.map((p) => [p.id, p]))

  const courses: AdminCourseVM[] = dbData.courses
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((course) => {
      const holeRows = dbData.holes.filter((h) => h.course_id === course.id)
      const byNumber = new Map(holeRows.map((h) => [h.hole_number, h]))
      const tees = dbData.tees
        .filter((t) => t.course_id === course.id)
        .sort((a, b) => (b.total_yardage ?? 0) - (a.total_yardage ?? 0) || a.name.localeCompare(b.name))

      const holeIds = new Set(holeRows.map((h) => h.id))
      const yardages: Record<string, number | null> = {}
      for (const y of dbData.hole_yardages) {
        if (holeIds.has(y.hole_id)) yardages[`${y.hole_id}|${y.tee_id}`] = y.yardage
      }

      return {
        course,
        tees,
        holes: Array.from({ length: 18 }, (_, i) => ({
          holeNumber: i + 1,
          row: byNumber.get(i + 1) ?? null,
        })),
        yardages,
        issues: courseCardIssues(course.id, dbData),
      }
    })

  const rounds: AdminRoundVM[] = dbData.rounds
    .slice()
    .sort((a, b) => a.round_number - b.round_number)
    .map((round) => {
      const course = coursesById.get(round.course_id)!
      const rps = dbData.round_players.filter((rp) => rp.round_id === round.id)
      const rpByPlayer = new Map(rps.map((rp) => [rp.player_id, rp]))

      // Every player gets a row, assigned or not: the pre-flight screen's whole job is
      // making an unassigned player impossible to miss.
      const participants: AdminParticipantVM[] = dbData.players
        .slice()
        .sort((a, b) => a.sort_order - b.sort_order)
        .map((p) => {
          const entered = new Set(
            dbData.scores
              .filter(
                (s) =>
                  s.round_id === round.id &&
                  s.player_id === p.id &&
                  (s.gross_strokes !== null || s.picked_up),
              )
              .map((s) => s.hole_number),
          )
          const row = rpByPlayer.get(p.id) ?? null
          // A did_not_play participant owes no holes — the same exclusion the scoring
          // engine and rpc_finalize_round apply.
          const owes = row !== null && row.status === 'playing'
          return {
            playerId: p.id,
            name: playersById.get(p.id)?.name ?? 'Player',
            row,
            missingHoles: owes ? 18 - entered.size : 0,
            thru: entered.size,
          }
        })

      const startIssues: string[] = []
      if (course.data_is_placeholder) startIssues.push('The course card is not published yet')
      if (rps.length === 0) startIssues.push('No tees or handicaps are set for this round')

      return { round, course, tees: dbData.tees.filter((t) => t.course_id === course.id), participants, startIssues }
    })

  const itinerary = (dbData.itinerary_items ?? [])
    .slice()
    .sort(
      (a, b) =>
        a.day.localeCompare(b.day) ||
        a.sort_order - b.sort_order ||
        (a.start_time ?? '').localeCompare(b.start_time ?? ''),
    )

  const lodgingAssignments = dbData.lodging_assignments ?? []
  const lodging: AdminLodgingVM[] = (dbData.lodging ?? [])
    .slice()
    .sort((a, b) => a.check_in.localeCompare(b.check_in) || a.property.localeCompare(b.property))
    .map((row) => ({
      row,
      assignments: lodgingAssignments.filter((a) => a.lodging_id === row.id),
    }))

  return {
    players: dbData.players.slice().sort((a, b) => a.sort_order - b.sort_order),
    courses,
    rounds,
    itinerary,
    lodging,
    settings: {
      pointsTable: pointsTableOf(dbData.settings),
      allowance: settingValue(dbData.settings, 'allowance', 1),
      handicapCap: settingValue(dbData.settings, 'handicap_cap', 18),
      purseMode: settingValue(dbData.settings, 'purse_mode', 'buyin'),
      purseWeights: settingValue(dbData.settings, 'purse_weights', {
        championship: 0.4,
        roundWinners: 0.3,
        ctp: 0.3,
      }),
      purseAmounts: settingValue(dbData.settings, 'purse_amounts', {}),
      ctpCarryMode: settingValue(dbData.settings, 'ctp_carry_mode', 'return'),
      assignedIndexFootnote: settingValue(dbData.settings, 'assigned_index_footnote', ''),
    },
  }
}

// ── Info: itinerary ────────────────────────────────────────────────────────────
// The public timeline. Grouped by day, each day's items ordered by sort_order then
// start_time. "Today" is decided in America/New_York (the trip's timezone), never the
// device locale — so a phone left on Pacific time still highlights the right day.

export interface ItineraryEntryVM {
  id: string
  time: string | null // "1:10 PM ET", or null for an all-day item
  category: ItinCategory
  title: string
  detail: string | null
  location: string | null
}

export interface ItineraryDayVM {
  day: string // 'YYYY-MM-DD'
  label: string // "Thursday, February 4"
  isToday: boolean
  entries: ItineraryEntryVM[]
}

export interface ItineraryVM {
  days: ItineraryDayVM[]
  isEmpty: boolean
}

/**
 * `todayET` is injectable for tests; in the app it defaults to the ET date of now.
 *
 * Each round's tee time joins its day as a "golf" entry, built from `rounds` rather than typed
 * into the itinerary, so moving a tee time in the Rounds editor moves it here too. It slots in
 * by time among that day's entries without disturbing their admin order, and is skipped on a
 * day that already has a golf item of its own (no doubles).
 */
export function buildItinerary(dbData: Db, todayET: string = etDateString(new Date())): ItineraryVM {
  const items = (dbData.itinerary_items ?? []).slice()
  const byDay = new Map<string, ItineraryItemRow[]>()
  for (const it of items) {
    const list = byDay.get(it.day) ?? []
    list.push(it)
    byDay.set(it.day, list)
  }

  const coursesById = new Map(dbData.courses.map((c) => [c.id, c]))
  const teeTimesByDay = new Map<string, ItineraryEntryVM[]>()
  for (const r of dbData.rounds) {
    if (!r.tee_time) continue
    if ((byDay.get(r.date) ?? []).some((it) => it.category === 'golf')) continue
    const entry: ItineraryEntryVM = {
      id: `tee-${r.id}`,
      time: formatTeeTime(r.tee_time),
      category: 'golf',
      title: `Tee time · ${coursesById.get(r.course_id)?.name ?? 'Course'}`,
      detail: `Round ${r.round_number}`,
      location: null,
    }
    teeTimesByDay.set(r.date, [...(teeTimesByDay.get(r.date) ?? []), entry])
    if (!byDay.has(r.date)) byDay.set(r.date, [])
  }
  const teeStartById = new Map(dbData.rounds.map((r) => [`tee-${r.id}`, r.tee_time ?? '']))

  const days: ItineraryDayVM[] = [...byDay.keys()]
    .sort()
    .map((day) => {
      const entries = byDay
        .get(day)!
        .slice()
        .sort(
          (a, b) =>
            a.sort_order - b.sort_order ||
            (a.start_time ?? '').localeCompare(b.start_time ?? '') ||
            a.title.localeCompare(b.title),
        )
        .map(
          (it): ItineraryEntryVM => ({
            id: it.id,
            time: formatTeeTime(it.start_time),
            category: it.category,
            title: it.title,
            detail: it.detail,
            location: it.location,
          }),
        )
      // Slot each tee time in before the first entry that starts later. Untimed entries stay
      // where the admin put them (they read as "all day" and sort first by convention).
      const startById = new Map(byDay.get(day)!.map((it) => [it.id, it.start_time]))
      for (const tee of teeTimesByDay.get(day) ?? []) {
        const teeMs = Date.parse(teeStartById.get(tee.id)!)
        const at = entries.findIndex((e) => {
          const s = startById.get(e.id) ?? (e.id.startsWith('tee-') ? teeStartById.get(e.id) : null)
          return s ? Date.parse(s) > teeMs : false
        })
        entries.splice(at === -1 ? entries.length : at, 0, tee)
      }
      return { day, label: formatDayLong(day), isToday: day === todayET, entries }
    })

  return { days, isEmpty: days.length === 0 }
}

// ── Info: lodging ────────────────────────────────────────────────────────────
export interface LodgingAssignmentVM {
  id: string
  playerName: string
  roomLabel: string | null
  sortOrder: number
}

export interface LodgingVM {
  properties: {
    id: string
    property: string
    checkIn: string // "Thu, Feb 4"
    checkOut: string
    nights: number
    confirmation: string | null
    notes: string | null
    assignments: LodgingAssignmentVM[]
  }[]
  isEmpty: boolean
}

function nightsBetween(checkIn: string, checkOut: string): number {
  const a = new Date(`${checkIn}T12:00:00-05:00`).getTime()
  const b = new Date(`${checkOut}T12:00:00-05:00`).getTime()
  return Math.max(0, Math.round((b - a) / 86_400_000))
}

export function buildLodging(dbData: Db): LodgingVM {
  const playersById = new Map(dbData.players.map((p) => [p.id, p]))
  const assignments = dbData.lodging_assignments ?? []

  const properties = (dbData.lodging ?? [])
    .slice()
    .sort((a, b) => a.check_in.localeCompare(b.check_in) || a.property.localeCompare(b.property))
    .map((l) => ({
      id: l.id,
      property: l.property,
      checkIn: formatDay(l.check_in),
      checkOut: formatDay(l.check_out),
      nights: nightsBetween(l.check_in, l.check_out),
      confirmation: l.confirmation,
      notes: l.notes,
      assignments: assignments
        .filter((a) => a.lodging_id === l.id)
        .map((a): LodgingAssignmentVM => {
          const p = playersById.get(a.player_id)
          return {
            id: a.id,
            playerName: p?.name ?? 'Unknown',
            roomLabel: a.room_label,
            sortOrder: p?.sort_order ?? 999,
          }
        })
        .sort((a, b) => a.sortOrder - b.sortOrder),
    }))

  return { properties, isEmpty: properties.length === 0 }
}

// ── Info: courses ──────────────────────────────────────────────────────────────
// The index and the per-course scorecard. Everything here is already hydrated (courses,
// tees, holes, hole_yardages); this only shapes it for reading. A course whose card is a
// placeholder (Bone Valley pre-publish) renders with nulls, never fabricated numbers.

/** The round that plays a given course, if any — used to order the index and label a page. */
function roundForCourse(courseId: string, dbData: Db): RoundRow | undefined {
  return dbData.rounds.find((r) => r.course_id === courseId)
}

export interface CourseIndexItemVM {
  id: string
  name: string
  architect: string
  yearOpened: number
  isPlaceholder: boolean
  roundNumber: number | null
  dayLabel: string | null
  par: number | null // the primary tee's par, when a tee exists
  totalYardage: number | null
}

export function buildCoursesIndex(dbData: Db): CourseIndexItemVM[] {
  return dbData.courses
    .map((course) => {
      const round = roundForCourse(course.id, dbData)
      const tees = dbData.tees.filter((t) => t.course_id === course.id)
      const primary = tees
        .slice()
        .sort((a, b) => (b.total_yardage ?? 0) - (a.total_yardage ?? 0))[0]
      return {
        id: course.id,
        name: course.name,
        architect: course.architect,
        yearOpened: course.year_opened,
        isPlaceholder: course.data_is_placeholder,
        roundNumber: round?.round_number ?? null,
        dayLabel: round ? formatDay(round.date) : null,
        par: primary?.par ?? null,
        totalYardage: primary?.total_yardage ?? null,
      }
    })
    .sort(
      (a, b) =>
        (a.roundNumber ?? 99) - (b.roundNumber ?? 99) || a.name.localeCompare(b.name),
    )
}

export interface CourseTeeVM {
  id: string
  name: string
  rating: number | null
  slope: number | null
  par: number
  totalYardage: number | null
  frontPar: number | null
  backPar: number | null
  frontYardage: number | null
  backYardage: number | null
}

export interface CourseHoleVM {
  holeNumber: number
  par: number | null
  strokeIndex: number | null
  yardageByTee: Record<string, number | null> // teeId -> yardage
}

export interface CourseDetailVM {
  course: CourseRow
  roundNumber: number | null
  dayLabel: string | null
  teeTime: string | null
  isPlaceholder: boolean
  tees: CourseTeeVM[]
  holes: CourseHoleVM[] // always 18
  // The tee this round is actually played from — the modal tee among the round's PLAYING
  // players (excludes DNP). Drives the scorecard's default single-column view on phones.
  // Null when the round has no player-tee assignments yet; the UI then falls back to a
  // middle tee. Self-correcting: updates the instant the real tees are entered pre-trip.
  groupTeeId: string | null
}

export function buildCourseDetail(courseId: string, dbData: Db): CourseDetailVM | null {
  const course = dbData.courses.find((c) => c.id === courseId)
  if (!course) return null

  const round = roundForCourse(course.id, dbData)
  const holeRows = dbData.holes.filter((h) => h.course_id === course.id)
  const byNumber = new Map(holeRows.map((h) => [h.hole_number, h]))
  const holeIds = new Set(holeRows.map((h) => h.id))
  const holeById = new Map(holeRows.map((h) => [h.id, h]))

  // yardage[teeId][holeNumber]
  const yByTeeHole = new Map<string, Map<number, number | null>>()
  for (const y of dbData.hole_yardages) {
    if (!holeIds.has(y.hole_id)) continue
    const holeNumber = holeById.get(y.hole_id)!.hole_number
    const m = yByTeeHole.get(y.tee_id) ?? new Map<number, number | null>()
    m.set(holeNumber, y.yardage)
    yByTeeHole.set(y.tee_id, m)
  }

  const tees: CourseTeeVM[] = dbData.tees
    .filter((t) => t.course_id === course.id)
    .sort((a, b) => (b.total_yardage ?? 0) - (a.total_yardage ?? 0) || a.name.localeCompare(b.name))
    .map((t) => {
      const yards = yByTeeHole.get(t.id)
      const sumRange = (from: number, to: number): number | null => {
        if (!yards) return null
        let total = 0
        for (let h = from; h <= to; h++) {
          const v = yards.get(h)
          if (v === null || v === undefined) return null
          total += v
        }
        return total
      }
      const sumParRange = (from: number, to: number): number | null => {
        let total = 0
        for (let h = from; h <= to; h++) {
          const p = byNumber.get(h)?.par
          if (p === null || p === undefined) return null
          total += p
        }
        return total
      }
      return {
        id: t.id,
        name: t.name,
        rating: t.rating,
        slope: t.slope,
        par: t.par,
        totalYardage: t.total_yardage,
        frontPar: sumParRange(1, 9),
        backPar: sumParRange(10, 18),
        frontYardage: sumRange(1, 9),
        backYardage: sumRange(10, 18),
      }
    })

  const holes: CourseHoleVM[] = Array.from({ length: 18 }, (_, i) => {
    const n = i + 1
    const row = byNumber.get(n)
    const yardageByTee: Record<string, number | null> = {}
    for (const t of tees) yardageByTee[t.id] = yByTeeHole.get(t.id)?.get(n) ?? null
    return {
      holeNumber: n,
      par: row?.par ?? null,
      strokeIndex: row?.stroke_index ?? null,
      yardageByTee,
    }
  })

  // Modal tee among this round's playing players (DNP excluded). Falls back to null when
  // no assignments exist for the round yet — the scorecard UI then picks a middle tee.
  let groupTeeId: string | null = null
  if (round) {
    const counts = new Map<string, number>()
    for (const rp of dbData.round_players) {
      if (rp.round_id !== round.id || rp.status === 'did_not_play') continue
      counts.set(rp.tee_id, (counts.get(rp.tee_id) ?? 0) + 1)
    }
    let best = -1
    for (const [teeId, n] of counts) {
      if (n > best) {
        best = n
        groupTeeId = teeId
      }
    }
  }

  return {
    course,
    roundNumber: round?.round_number ?? null,
    dayLabel: round ? formatDay(round.date) : null,
    teeTime: round ? formatTeeTime(round.tee_time) : null,
    isPlaceholder: course.data_is_placeholder,
    tees,
    holes,
    groupTeeId,
  }
}

// ── Info: players — course handicap per course ──────────────────────────────────
// Each player's PLAYING handicap at each round's tee, computed LIVE from the player's
// current index (CLAUDE.md §Scoring — the index is read live, never a per-round snapshot),
// so the reference page moves the instant an index is edited on the admin Players tab. This
// is the player's own handicap (post allowance/cap/override), NOT the play-off-the-low
// relative figure the scorecard uses.

export interface PlayerCourseHandicapVM {
  roundNumber: number
  courseName: string
  teeName: string | null
  playingHandicap: number | null // null when the player is not assigned / DNP / no card
  didNotPlay: boolean
}

export function buildPlayerCourseHandicaps(dbData: Db): Map<string, PlayerCourseHandicapVM[]> {
  const coursesById = new Map(dbData.courses.map((c) => [c.id, c]))
  const teesById = new Map(dbData.tees.map((t) => [t.id, t]))
  const rounds = dbData.rounds.slice().sort((a, b) => a.round_number - b.round_number)
  const out = new Map<string, PlayerCourseHandicapVM[]>()

  for (const player of dbData.players) {
    const rows: PlayerCourseHandicapVM[] = rounds.map((round) => {
      const course = coursesById.get(round.course_id)
      const rp = dbData.round_players.find(
        (x) => x.round_id === round.id && x.player_id === player.id,
      )
      const tee = rp ? teesById.get(rp.tee_id) : undefined
      const didNotPlay = rp?.status === 'did_not_play'

      let playingHandicap: number | null = null
      if (rp && tee && !didNotPlay) {
        const result = computeHandicap({
          index: player.handicap_index ?? rp.index_used,
          rating: tee.rating,
          slope: tee.slope,
          par: tee.par,
          allowancePct: rp.allowance_used,
          cap: rp.cap_used,
        })
        playingHandicap = resolveStrokesReceived(result.strokesReceived, rp.manual_override).value
      }

      return {
        roundNumber: round.round_number,
        courseName: course?.name ?? 'Course',
        teeName: tee?.name ?? null,
        playingHandicap,
        didNotPlay,
      }
    })
    out.set(player.id, rows)
  }

  return out
}

// ── Round recap — the live round story ───────────────────────────────────────
// ONE view model driven by round state: the same card evolves opening → moving →
// closing → final as scores come in, then settles into the recap. No new scoring
// math — everything is assembled from the round detail + championship data every
// other screen uses. Rendered on /rounds/:n once play has begun; it re-derives on
// every score change through the normal useLiveQuery path (live on all four phones).
export type RecapAct = 'opening' | 'moving' | 'closing' | 'final'

export interface RecapWinner {
  name: string
  points: number
}
export interface RecapStanding {
  playerId: string
  position: number // place in the round; a countback loser sits behind the winner
  name: string
  points: number
  thru: number
  projection: number | null
  gapToLeader: number // points behind the leader (0 for the leader)
}
export interface RecapCtpWinner {
  holeNumber: number
  name: string | null // the winner's name, or null when there is no winner
  recorded: boolean // a ctp_results row exists for this hole (an explicit "no winner" vs nothing entered)
  open: boolean // hole not yet played (live) — distinct from a played hole with no result recorded
}
export interface RecapMover {
  name: string
  from: number
  to: number
  change: number // from - to; > 0 means moved up
}
export interface RecapHoleLeaders {
  holeNumber: number
  order: string[] // playing playerIds ranked by cumulative points through this hole, desc
  inPlay: boolean // at least one player has completed this hole
  leader: string | null // the SOLE leader, or null when the lead is shared (or the hole is unplayed)
  flip: boolean // a different player stands alone in front than the last one who did
}
export interface RecapPlayer {
  playerId: string
  name: string
  short: string // first name, for chips + legend
  colorIndex: number // STABLE identity slot (by sort order) — never re-keyed as the board moves
}
/** One headline is a few segments; `gold` marks the part rendered as leader/winner status. */
export interface RecapHeadlineSeg {
  text: string
  gold?: boolean
}
export interface RecapHighlight {
  name: string
  holeNumber: number
  points: number
  label: string // "net eagle" | "net birdie"
}
export interface RoundRecapVM {
  round: RoundRow
  course: CourseRow
  act: RecapAct
  complete: boolean // every playing player thru the counted window
  official: boolean // round.status === 'final'
  /** Every score is in but nobody has finalized the round. The story reads as a result (Kyle
   *  2026-10-02: "top" was weird); only the badge, footer and payout row say awaiting sign-off. */
  pending: boolean
  live: boolean // still in progress (drives the pulse dot / present tense)
  roundThru: number // furthest any playing player has reached
  remaining: number // counted holes still to play
  headline: RecapHeadlineSeg[]
  narrative: string
  winners: RecapWinner[] // co-winners share the top on a tie
  /** Final only: the round was decided by a countback among players level on points. */
  onCountback: boolean
  margin: number // top points minus the best non-winner; 0 when tied at the top
  runnerUp: RecapWinner | null
  standing: RecapStanding[] // this round's order (playing only), desc
  roundWinnerCents: number
  highlights: RecapFact[] // point-native superlatives, ranked by notability (most interesting first)
  biggestMove: RecapMover | null
  ctpWinners: RecapCtpWinner[]
  nextPar3: number | null // next unplayed par 3 (live drama)
  parThreeCount: number
  leadChangeCount: number
  holeLeaders: RecapHoleLeaders[]
  players: RecapPlayer[] // playing players, leaderboard order
  week: RecapWeekVM | null // what this round is doing to the overall championship (null on round 1)
  dispatch: string // one line of editorial voice, situation-picked
}

/** One player's line in the overall (championship) standings as of this round. */
export interface RecapWeekRow {
  playerId: string
  name: string
  overall: number // cumulative points through this round
  position: number
  change: number // positions moved this round; > 0 = climbed
}
export interface RecapWeekVM {
  throughLabel: string // "round 3 live" | "after 3 of 4"
  line: string // voice line about the trip race
  rows: RecapWeekRow[] // overall order, desc
  leaderName: string
}

/** One picked highlight fact — a label + a display value, ranked by how interesting it is. */
export interface RecapFact {
  key: string
  label: string
  value: string
  notability: number // higher = more interesting; candidates with 0 are dropped
}

function firstName(name: string): string {
  return name.split(/\s+/)[0] || name
}

/** One line of voice, deterministic — picks the strongest hook the round currently offers. */
function pickDispatch(x: {
  act: RecapAct
  leadLabel: string
  multi: boolean
  margin: number
  remaining: number
  theShort: string
  biggestMove: RecapMover | null
  winnerTookWeek: boolean
}): string {
  const { act, leadLabel, multi, margin, remaining, theShort, winnerTookWeek } = x
  const final = act === 'final'
  const late = final || act === 'closing'
  if (final && winnerTookWeek) return `${leadLabel} came for the round and left with the week.`
  if (late && !multi && margin >= 6) return `${leadLabel} ${final ? 'turned' : 'is turning'} it into a procession.`
  if (late && margin <= 1)
    return final ? 'It went to the very last holes.' : 'Nothing to separate them down the stretch.'
  switch (act) {
    case 'opening':
      return `${leadLabel} away first. A long way to go on ${theShort}.`
    case 'moving':
      return multi ? 'Still everything to play for.' : `${leadLabel} ${margin >= 6 ? 'well' : 'edging'} clear.`
    case 'closing':
      return `${remaining === 0 ? 'The last hole' : `${remaining} to play`}${margin > 0 ? `, ${margin} in hand` : ', all square'}.`
    default:
      return multi ? `Honours shared on ${theShort}.` : `${leadLabel} closes out ${theShort}.`
  }
}

/**
 * The highlight picker: computes every point-native superlative the round can offer, scores each
 * by how interesting it is, drops the ones with no signal, and returns them ranked. The card shows
 * the top one or two — so a net eagle beats a quiet "+2", a meltdown can win the slot, and nothing
 * ever renders a dead value. Everything is derived from the per-hole Stableford points.
 */
function buildHighlights(a: {
  playing: PlayerRoundVM[]
  holesCounted: number
  holeLeaders: RecapHoleLeaders[]
  act: RecapAct
  winPoints: number
  priorBestRound: number | null
}): RecapFact[] {
  const { playing, holesCounted, holeLeaders, act, winPoints, priorBestRound } = a
  const fn = firstName
  const done = (p: PlayerRoundVM) => p.holeResults.filter((h) => h.completed)
  const ptsMap = (p: PlayerRoundVM) =>
    new Map(done(p).map((h) => [h.holeNumber, h.points ?? 0] as [number, number]))
  const cands: RecapFact[] = []

  // Against the number — points vs net-Stableford par pace (2/hole). The golfer's measure.
  {
    let best: { p: PlayerRoundVM; v: number } | null = null
    for (const p of playing) {
      const v = p.totalPoints - 2 * p.thru
      if (p.thru >= 3 && (best === null || v > best.v)) best = { p, v }
    }
    if (best && best.v > 0)
      cands.push({ key: 'vsnum', label: 'Against the number', value: `${fn(best.p.name)} · +${best.v}`, notability: best.v * 8 })
  }

  // Net birdies (3+), with a bump for eagles (4+).
  {
    let best: { p: PlayerRoundVM; b: number; e: number } | null = null
    for (const p of playing) {
      let b = 0
      let e = 0
      for (const h of done(p)) {
        const pts = h.points ?? 0
        if (pts >= 3) b++
        if (pts >= 4) e++
      }
      if (b > 0 && (best === null || b > best.b)) best = { p, b, e }
    }
    if (best)
      cands.push({ key: 'birdies', label: 'Net birdies', value: `${fn(best.p.name)} · ${best.b}`, notability: best.b * 15 + best.e * 15 })
  }

  // Shot of the day — single best hole (net birdie or better).
  {
    // A hole in one outranks any number of points, and is never "a net eagle".
    let best: { p: PlayerRoundVM; pts: number; hole: number; ace: boolean } | null = null
    for (const p of playing)
      for (const h of done(p)) {
        const pts = h.points ?? 0
        const ace = h.grossStrokes === 1 && !h.pickedUp
        if ((ace || pts >= 3) && (best === null || (ace && !best.ace) || (ace === best.ace && pts > best.pts))) best = { p, pts, hole: h.holeNumber, ace }
      }
    if (best)
      cands.push({
        key: 'shot',
        label: 'Shot of the day',
        value: `${fn(best.p.name)} · ${best.ace ? 'hole in one' : best.pts >= 4 ? 'net eagle' : 'net birdie'}, ${ordinalOf(best.hole)}`,
        notability: best.ace ? 200 : best.pts >= 4 ? 80 : 45,
      })
  }

  // Best nine — a full front or full back nine's points.
  {
    let best: { p: PlayerRoundVM; pts: number; side: string } | null = null
    for (const p of playing) {
      const m = ptsMap(p)
      if (holesCounted >= 9) {
        let ok = true
        let sum = 0
        for (let h = 1; h <= 9; h++) {
          if (!m.has(h)) { ok = false; break }
          sum += m.get(h)!
        }
        if (ok && (best === null || sum > best.pts)) best = { p, pts: sum, side: 'front' }
      }
      if (holesCounted >= 18) {
        let ok = true
        let sum = 0
        for (let h = 10; h <= 18; h++) {
          if (!m.has(h)) { ok = false; break }
          sum += m.get(h)!
        }
        if (ok && (best === null || sum > best.pts)) best = { p, pts: sum, side: 'back' }
      }
    }
    if (best && best.pts > 18)
      cands.push({ key: 'nine', label: 'Best nine', value: `${fn(best.p.name)} · ${best.pts} ${best.side}`, notability: (best.pts - 18) * 5 })
  }

  // Hot streak — best three consecutive played holes.
  {
    let best: { p: PlayerRoundVM; sum: number; s: number } | null = null
    for (const p of playing) {
      const m = ptsMap(p)
      for (let s = 1; s + 2 <= holesCounted; s++) {
        if (m.has(s) && m.has(s + 1) && m.has(s + 2)) {
          const sum = m.get(s)! + m.get(s + 1)! + m.get(s + 2)!
          if (best === null || sum > best.sum) best = { p, sum, s }
        }
      }
    }
    if (best && best.sum >= 7)
      cands.push({ key: 'streak', label: 'Hot streak', value: `${fn(best.p.name)} · ${best.sum} on ${best.s}–${best.s + 2}`, notability: (best.sum - 6) * 10 })
  }

  // Scoring streak — longest run of holes without a blank.
  {
    let best: { p: PlayerRoundVM; run: number } | null = null
    for (const p of playing) {
      const m = ptsMap(p)
      let run = 0
      let top = 0
      for (let h = 1; h <= holesCounted; h++) {
        if (m.has(h) && m.get(h)! >= 1) { run++; top = Math.max(top, run) } else if (m.has(h)) run = 0
      }
      if (best === null || top > best.run) best = { p, run: top }
    }
    if (best && best.run >= 6)
      cands.push({ key: 'sstreak', label: 'Scoring streak', value: `${fn(best.p.name)} · ${best.run} straight`, notability: (best.run - 4) * 8 })
  }

  // Scoring holes — the cleanest card (fewest blanks), notable only when near-perfect.
  {
    let best: { p: PlayerRoundVM; scored: number; total: number; blanks: number } | null = null
    for (const p of playing) {
      const d = done(p)
      const scored = d.filter((h) => (h.points ?? 0) >= 1).length
      const blanks = d.length - scored
      if (d.length >= 6 && (best === null || blanks < best.blanks)) best = { p, scored, total: d.length, blanks }
    }
    if (best) {
      const n = best.blanks === 0 ? 40 : best.blanks === 1 ? 12 : 0
      if (n > 0)
        cands.push({ key: 'scoring', label: 'Scoring holes', value: `${fn(best.p.name)} · ${best.scored} of ${best.total}`, notability: n })
    }
  }

  // Blow-ups — the most blank holes (the roast).
  {
    let best: { p: PlayerRoundVM; blanks: number } | null = null
    for (const p of playing) {
      const blanks = done(p).filter((h) => (h.points ?? 0) === 0).length
      if (best === null || blanks > best.blanks) best = { p, blanks }
    }
    if (best && best.blanks >= 3)
      cands.push({ key: 'blanks', label: 'Blow-ups', value: `${fn(best.p.name)} · ${best.blanks} blanks`, notability: best.blanks * 14 })
  }

  // Time in front — holes spent leading (from the ribbon).
  {
    const led = new Map<string, number>()
    for (const h of holeLeaders) if (h.leader) led.set(h.leader, (led.get(h.leader) ?? 0) + 1)
    let best: { p: PlayerRoundVM; n: number } | null = null
    for (const p of playing) {
      const n = led.get(p.playerId) ?? 0
      if (best === null || n > best.n) best = { p, n }
    }
    if (best && best.n >= 3)
      cands.push({ key: 'front', label: 'In front', value: `${fn(best.p.name)} · led ${best.n}`, notability: Math.min(best.n * 3, 28) })
  }

  // Low round of the trip — is this the best single round posted so far? (Only once it's done.)
  if (act === 'final' && priorBestRound !== null && winPoints > 0 && winPoints >= priorBestRound)
    cands.push({ key: 'lowround', label: 'Trip', value: `${winPoints} · low round so far`, notability: 70 })

  return cands.filter((c) => c.notability > 0).sort((x, y) => y.notability - x.notability)
}

export function buildRoundRecap(roundNumber: number, dbData: Db): RoundRecapVM | null {
  const detail = buildRoundDetail(roundNumber, dbData)
  if (!detail) return null
  const { round, course, holes, holesCounted } = detail

  // Nothing to recap until a real, started round has scores on the board.
  if (round.status === 'upcoming' || round.status === 'abandoned') return null
  if (!holes || course.data_is_placeholder) return null

  const playing = detail.leaderboard // already playing-only, desc by points
  if (playing.length === 0 || playing.every((p) => p.thru === 0)) return null

  const complete = playing.every((p) => p.thru === holesCounted)
  const official = round.status === 'final'
  const live = !official && !complete
  const pending = complete && !official
  const roundThru = Math.max(...playing.map((p) => p.thru))
  const remaining = Math.max(0, holesCounted - roundThru)

  // The act is derived purely from progress + status — this is the state machine.
  const act: RecapAct =
    official || complete ? 'final' : remaining <= 4 ? 'closing' : roundThru >= 6 ? 'moving' : 'opening'

  // Winner(s) / current leader(s) + margin. While the round is live, everyone level on
  // points shares the lead; once it is final the round's own tiebreak (countback) decides
  // the winner — the same resolution the Money page pays off.
  const top = playing[0].totalPoints
  const resolved = act === 'final' ? resolveRoundWinnerIds(detail) : null
  const winnerIds = new Set(
    resolved && resolved.ids.length > 0
      ? resolved.ids
      : playing.filter((p) => p.totalPoints === top).map((p) => p.playerId),
  )
  const onCountback = resolved?.onCountback ?? false
  const winners: RecapWinner[] = playing
    .filter((p) => winnerIds.has(p.playerId))
    .map((p) => ({ name: p.name, points: p.totalPoints }))
  const multi = winners.length > 1
  // The best of the rest — on a countback win this is the player who lost the countback,
  // so the margin is 0 and the copy says "on countback" instead of "by N".
  const firstLoser = playing.find((p) => !winnerIds.has(p.playerId)) ?? null
  const margin = firstLoser ? top - firstLoser.totalPoints : 0
  const runnerUp = firstLoser ? { name: firstLoser.name, points: firstLoser.totalPoints } : null
  // Winners first, then everyone else in points order. The card used to list by points alone,
  // so a countback win put the player who LOST it on top, in gold, under a headline naming the
  // other one. The place says it too: level on points but beaten on countback is behind.
  const ranked = [...playing.filter((p) => winnerIds.has(p.playerId)), ...playing.filter((p) => !winnerIds.has(p.playerId))]
  const placeOf = (p: PlayerRoundVM): number =>
    winnerIds.has(p.playerId)
      ? 1
      : Math.max(winnerIds.size, playing.filter((x) => x.totalPoints > p.totalPoints).length) + 1
  const standing: RecapStanding[] = ranked.map((p) => ({
    playerId: p.playerId,
    position: placeOf(p),
    name: p.name,
    points: p.totalPoints,
    thru: p.thru,
    projection: p.projection,
    gapToLeader: top - p.totalPoints,
  }))

  const roundWinnerCents = roundPurses(dbData).get(roundNumber) ?? 0

  // The overall championship as of this round, the biggest mover, and the best single round
  // posted before this one (for the "low round of the trip" highlight) — all from the SAME
  // cumulative standings. Only meaningful once a prior round counts; the week stays null on r1.
  let biggestMove: RecapMover | null = null
  let week: RecapWeekVM | null = null
  let priorBestRound: number | null = null
  // True only when the SINGLE round winner is now the sole week leader and wasn't before —
  // "came for the round and left with the week" (audit F-002: it used to fire for any player
  // who merely moved up a place, contradicting the week line on the same card).
  let winnerTookWeek = false
  const countingBefore = dbData.rounds.some(
    (r) => r.round_number < roundNumber && (r.status === 'final' || r.status === 'in_progress'),
  )
  if (countingBefore) {
    const champs = buildChampionships(dbData)
    let mx = 0
    let anyPrior = false
    for (const c of champs)
      for (const r of c.byRound)
        if (r.counts && r.roundNumber < roundNumber) {
          anyPrior = true
          if (r.points > mx) mx = r.points
        }
    priorBestRound = anyPrior ? mx : null
    const nmById = new Map(dbData.players.map((p) => [p.id, p.name]))
    // Break the week's ties on the real chain (best round → holes won → countback), over the
    // rounds up to each point — otherwise a points tie names an arbitrary week leader (F-011).
    const countingNums = (upto: number) =>
      dbData.rounds
        .filter((r) => r.round_number <= upto && (r.status === 'final' || r.status === 'in_progress'))
        .map((r) => r.round_number)
    const detailsFor = (nums: number[]) => {
      const m = new Map<number, RoundDetailVM | null>()
      for (const rn of nums) m.set(rn, buildRoundDetail(rn, dbData))
      return m
    }
    const nowNums = countingNums(roundNumber)
    const beforeNums = countingNums(roundNumber - 1)
    const breakTieNow = buildOverallTiebreak(champs, detailsFor(nowNums), nowNums).breakTie
    const breakTieBefore = buildOverallTiebreak(champs, detailsFor(beforeNums), beforeNums).breakTie
    const beforePos = new Map(
      standingsThroughRound(champs, roundNumber - 1, breakTieBefore).map((r) => [r.playerId, r.position]),
    )
    const after = standingsThroughRound(champs, roundNumber, breakTieNow) // sorted by position
    const weekRows: RecapWeekRow[] = after.map((r) => ({
      playerId: r.playerId,
      name: nmById.get(r.playerId) ?? 'Unknown',
      overall: r.total,
      position: r.position,
      change: (beforePos.get(r.playerId) ?? r.position) - r.position,
    }))
    for (const row of weekRows) {
      if (row.change > 0 && (!biggestMove || row.change > biggestMove.change)) {
        biggestMove = { name: row.name, from: row.position + row.change, to: row.position, change: row.change }
      }
    }
    const wl = weekRows[0]
    const gap2 = weekRows[1] ? wl.overall - weekRows[1].overall : 0
    const weekShared =
      weekRows[1] != null && weekRows[0].position === weekRows[1].position && weekRows[0].overall === weekRows[1].overall
    const line = weekShared
      ? `${firstName(wl.name)} and ${firstName(weekRows[1].name)} share the week lead.`
      : wl.change > 0
        ? `${firstName(wl.name)} ${live ? 'moves into the week lead' : 'takes the week lead'}${gap2 > 0 ? ` by ${gap2}` : ''}.`
        : `${firstName(wl.name)} holds the week lead${gap2 > 0 ? ` by ${gap2}` : ''}.`
    const winnerId = winnerIds.size === 1 ? [...winnerIds][0] : null
    winnerTookWeek =
      !multi && winnerId !== null && wl.playerId === winnerId && !weekShared && (beforePos.get(winnerId) ?? 99) !== 1
    const countingThrough = dbData.rounds.filter(
      (r) => r.round_number <= roundNumber && (r.status === 'final' || r.status === 'in_progress'),
    ).length
    week = {
      throughLabel: live ? `round ${roundNumber} live` : `after ${countingThrough} of ${dbData.rounds.length}`,
      line,
      rows: weekRows,
      leaderName: wl.name,
    }
  }

  // Closest to pin — every par 3: a winner, a played carry, or still open (live).
  const parThrees = holes.filter((h) => h.par === 3).map((h) => h.holeNumber).sort((a, b) => a - b)
  const ctpByHole = new Map<number, string | null>()
  const nameById = new Map(dbData.players.map((p) => [p.id, p.name]))
  for (const c of dbData.ctp_results) {
    if (c.round_id !== round.id) continue
    ctpByHole.set(c.hole_number, c.player_id ? nameById.get(c.player_id) ?? null : null)
  }
  const ctpWinners: RecapCtpWinner[] = parThrees.map((holeNumber) => ({
    holeNumber,
    name: ctpByHole.has(holeNumber) ? ctpByHole.get(holeNumber) ?? null : null,
    recorded: ctpByHole.has(holeNumber),
    open: !ctpByHole.has(holeNumber) && holeNumber > roundThru,
  }))
  const nextPar3 = parThrees.find((h) => h > roundThru) ?? null

  // Stable identity colours: keyed by sort order, so a player's ribbon colour never changes as
  // the board reshuffles mid-round.
  const colorRank = new Map(
    playing
      .slice()
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .map((p, i) => [p.playerId, i]),
  )
  const players: RecapPlayer[] = playing.map((p) => ({
    playerId: p.playerId,
    name: p.name,
    short: firstName(p.name),
    colorIndex: colorRank.get(p.playerId) ?? 0,
  }))

  // Lead-change timeline — cumulative points per player through each counted hole.
  const running = new Map<string, number>(playing.map((p) => [p.playerId, 0]))
  const holeLeaders: RecapHoleLeaders[] = []
  let leadChangeCount = 0
  let prevLeader: string | null = null
  for (let hole = 1; hole <= holesCounted; hole++) {
    let inPlay = false
    for (const p of playing) {
      const hr = p.holeResults.find((h) => h.holeNumber === hole)
      if (hr?.completed) {
        running.set(p.playerId, (running.get(p.playerId) ?? 0) + (hr.points ?? 0))
        inPlay = true
      }
    }
    const order = playing
      .slice()
      .sort(
        (a, b) =>
          (running.get(b.playerId) ?? 0) - (running.get(a.playerId) ?? 0) || a.sortOrder - b.sortOrder,
      )
      .map((p) => p.playerId)
    // Only a sole leader holds the lead. Drawing level is not a change; the count moves when
    // the next player to stand alone in front is a different one.
    const best = running.get(order[0]) ?? 0
    const level = order.length > 1 && (running.get(order[1]) ?? 0) === best
    const leader = inPlay && !level ? order[0] : null
    const flip = leader !== null && prevLeader !== null && leader !== prevLeader
    if (flip) leadChangeCount++
    if (leader !== null) prevLeader = leader
    holeLeaders.push({ holeNumber: hole, order, inPlay, leader, flip })
  }

  // ── Headline + narrative, templated per act (deterministic, no AI) ──
  const leadLabel = winners.map((w) => firstName(w.name)).join(' & ')
  const runnerFirst = runnerUp ? firstName(runnerUp.name) : null
  const theShort = courseWithArticle(course.name)
  const winPoints = winners[0]?.points ?? 0

  let headline: RecapHeadlineSeg[]
  switch (act) {
    case 'opening':
      headline = [{ text: leadLabel, gold: true }, { text: ' out of the gate.' }]
      break
    case 'moving':
      headline = [
        { text: leadLabel, gold: true },
        // "At the turn" is the 9th and nowhere else. It used to cover everything up to the
        // 10th, so the card said it from the 6th hole on.
        { text: multi ? ' share the lead.' : roundThru === 9 ? ' leads at the turn.' : ' out front.' },
      ]
      break
    case 'closing':
      headline =
        margin > 0
          ? [{ text: remaining === 0 ? `${margin} to hold on the last.` : `${margin} to hold, ${remaining} to play.` }]
          : [{ text: remaining === 0 ? 'All square on the last.' : `All square, ${remaining} to play.` }]
      break
    default: // final
      headline = [
        { text: leadLabel, gold: true },
        { text: multi ? ` share ${theShort}.` : ` takes ${theShort}${onCountback ? ' on countback' : ''}.` },
      ]
  }

  const marginPhrase =
    margin > 0
      ? `, ${margin} clear of ${runnerFirst}`
      : multi
        ? ', level at the top'
        : onCountback && runnerFirst
          ? `, level with ${runnerFirst}, decided on countback`
          : ''
  let narrative: string
  switch (act) {
    case 'opening':
      narrative = `${roundThru} hole${roundThru === 1 ? '' : 's'} into ${theShort}, ${leadLabel} ${
        multi ? 'set' : 'sets'
      } the early pace${marginPhrase}.`
      break
    case 'moving':
      narrative = `${leadLabel} ${multi ? 'lead' : 'leads'} through ${roundThru}${marginPhrase}.`
      break
    case 'closing':
      narrative =
        margin > 0
          ? `${leadLabel} ${multi ? 'carry' : 'carries'} a ${margin}-point lead into the closing stretch${
              nextPar3 ? `; the par-3 ${ordinalOf(nextPar3)} still to come` : ''
            }.`
          : `Nothing between them ${remaining === 0 ? 'on the last' : `with ${remaining} to play`}${
              nextPar3 ? `; the par-3 ${ordinalOf(nextPar3)} could decide it` : ''
            }.`
      break
    default: {
      // final. The holes-won / biggest-move numbers show as their own fact rows, so the
      // narrative only adds the mover storyline (round 2+), never a line that repeats them.
      const moverClause = biggestMove
        ? ` ${firstName(biggestMove.name)} was the big mover, ${ordinalOf(biggestMove.from)} to ${ordinalOf(
            biggestMove.to,
          )} overall.`
        : ''
      narrative = `${leadLabel} ${multi ? 'share' : 'takes'} ${theShort}${margin > 0 ? ` by ${margin}` : ''} with ${winPoints} pts.${moverClause}`
    }
  }

  // ── Highlights: point-native superlatives, ranked so the most interesting one wins the slot
  //    (and nothing shows a dead value early). ──
  const highlights = buildHighlights({ playing, holesCounted, holeLeaders, act, winPoints, priorBestRound })

  // ── Dispatch: one line of editorial voice, chosen by the strongest hook available ──
  const dispatch = pickDispatch({ act, leadLabel, multi, margin, remaining, theShort, biggestMove, winnerTookWeek })

  return {
    week,
    dispatch,
    round,
    course,
    act,
    complete,
    official,
    pending,
    live,
    roundThru,
    remaining,
    headline,
    narrative,
    winners,
    onCountback,
    margin,
    runnerUp,
    standing,
    roundWinnerCents,
    highlights,
    biggestMove,
    ctpWinners,
    nextPar3,
    parThreeCount: parThrees.length,
    leadChangeCount,
    holeLeaders,
    players,
  }
}
