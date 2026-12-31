import { buildRoundDetail, buildStandings, resolveRoundWinnerIds, roundPurses } from './compute'
import { currentLiveRoundNumber } from './currentRound'
import { stripTags } from '@/lib/speech/tags'
import type { Db, PlayerRoundVM } from './compute'
import { buildFieldStory, shotOf, SHOT } from './fieldStory'
import type { StoryEntry, StoryVM } from './fieldStory'
import { purseSettingsOf } from './money'
import { courseShortName, etDateString, formatTeeTime, ordinalOf } from '@/lib/format'

/**
 * The radio call: a broadcaster's update read out loud by the phone's built-in voice (speak.ts).
 * Kyle 2026-10-11: "cover the last few holes, what happened the past nine, what's upcoming … a
 * plethora of scenarios based on what hole we're on … let it have some fun."
 *
 * Analysis first, then prose, like the Field Report it builds on (only a half-finished hole and
 * the finale's last hole still read its lines). Which segments play depends on the PHASE:
 *
 *   preview  (no hole saved yet) → welcome, tee time, who gets shots, the week, the 1st hole
 *   early 1–3 · front 4–8 · back 10–14 · closing 15–17
 *            → open, the last couple of holes, a stretch review once there's one to review,
 *              color notes, what's at stake today and for the week, the next hole, close
 *   turn (9) → open, the front nine reviewed, notes, stakes, the 10th, close
 *   final    → a highlights show: result, how it was won, play of the day, the field, a blooper
 *
 * Every line is picked from a pool with `rand`, so two taps on the same hole sound different;
 * tests pass a fixed `rand`. Names only, never a pronoun, so no line guesses one.
 */

export type CallPhase = 'preview' | 'early' | 'front' | 'turn' | 'back' | 'closing' | 'final'

/** A lead the listener actually heard called: who, by how much, after which hole. */
export interface HeardLead {
  through: number
  leaderId: string
  gap: number
}

/**
 * What this phone's listener has already heard this round (from the call log, never from a call
 * that wasn't played): the last hole covered, the leads called, and the callbacks already used.
 */
export interface CallMemory {
  since?: number
  heard?: readonly HeardLead[]
  spent?: readonly string[]
  /** The last call heard had the host in it (or his refusal): he sits the next one out. */
  hostLast?: boolean
}

export interface Composed {
  lines: string[]
  used: string[]
  /** The sole lead this call stated, if it named the leader: what a later call may call back to. */
  lead: { leaderId: string; gap: number } | null
  /** Callback keys this call spent, so no later call repeats one. */
  spent: string[]
}

export interface RadioCallVM {
  roundNumber: number
  phase: CallPhase
  /** What this call covers right now, for the Admin card: "Round 2 · live, through 12". */
  label: string
  /** Holes the whole group has finished in this round (0 before the first tee shot). */
  through: number
  /** The lines to read, one utterance each. Call again for a different take. */
  script: (rand?: () => number) => string[]
  /**
   * The same, steering clear of the line templates in `avoid` (the phone's recent calls), and
   * reporting which templates it used so the next call can avoid them in turn. `since` is the
   * last hole of this round the listener already heard called (from the phone's call log), so a
   * live call covers what happened after it and not the same hole twice.
   */
  compose: (rand?: () => number, avoid?: ReadonlySet<string>, memory?: number | CallMemory) => Composed
}

type Hr = PlayerRoundVM['holeResults'][number]

/**
 * Trip lore (Kyle 2026-10-11): one label each when the field is introduced, nothing more ("too
 * much emphasis on the champion bit"). Adam Hersh won the inaugural Board of Directors Classic; Jon
 * Aronson and Chris Denove are the returning champions; Kyle Siegel built the app. Matched by surname.
 */
const LORE = { inaugural: 'Hersh', returning: ['Aronson', 'Denove'], builder: 'Siegel' }
const surname = (name: string) => name.trim().split(/\s+/).slice(-1)[0] ?? ''

interface Pl {
  id: string
  first: string
  holes: Map<number, Hr>
  ownStrokes: number // own playing strokes before the low-man subtraction (preview only)
  strokes: number // strokes actually received today
}

const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve']
const words = (n: number) => NUMBER_WORDS[n] ?? String(n)
const first = (name: string) => name.split(/\s+/)[0] || name
const plural = (n: number, one: string, many = `${one}s`) => `${words(n)} ${n === 1 ? one : many}`
function listOf(items: string[]): string {
  if (items.length <= 1) return items[0] ?? ''
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`
}
/** The trip's payouts, with the round prize as THIS round pays it (an abandoned round's share
 *  is spread over the others, so it can be more than the setting). */
const pursesFor = (c: { db: Db; roundNumber: number }) => ({
  ...purseSettingsOf(c.db),
  roundWinnerCents: roundPurses(c.db).get(c.roundNumber) ?? 0,
})
const dollars = (cents: number) => `$${Math.round(cents / 100)}`

/**
 * The round the call follows: the live one; else the next one when it's that round's day (the
 * first-tee preview, before anyone presses Start round); else the last final one; else round 1.
 */
function focusRounds(db: Db, todayET: string): { roundNumber: number; preview: boolean }[] {
  const rounds = db.rounds.filter((r) => r.status !== 'abandoned').sort((a, b) => a.round_number - b.round_number)
  const live = rounds.find((r) => r.round_number === currentLiveRoundNumber(rounds))
  if (live) return [{ roundNumber: live.round_number, preview: false }]
  const next = rounds.find((r) => r.status === 'upcoming')
  const lastFinal = rounds.filter((r) => r.status === 'final').pop()
  const out: { roundNumber: number; preview: boolean }[] = []
  if (next && (!lastFinal || next.date === todayET)) out.push({ roundNumber: next.round_number, preview: true })
  if (lastFinal) out.push({ roundNumber: lastFinal.round_number, preview: false })
  return out
}

export function buildRadioCall(db: Db, todayET: string = etDateString(new Date())): RadioCallVM | null {
  // A preview of a round nobody has been set up for yet falls back to the last final round.
  for (const focus of focusRounds(db, todayET)) {
    const vm = callFor(db, focus)
    if (vm) return vm
  }
  return null
}

function callFor(db: Db, focus: { roundNumber: number; preview: boolean }): RadioCallVM | null {
  const detail = buildRoundDetail(focus.roundNumber, db)
  if (!detail || !detail.holes || detail.course.data_is_placeholder) return null
  const holes = detail.holes
  const n = detail.holesCounted
  const players: Pl[] = detail.players
    .filter((p) => p.status === 'playing')
    .map((p) => ({
      id: p.playerId,
      first: first(p.name),
      holes: new Map(p.holeResults.map((h) => [h.holeNumber, h])),
      ownStrokes: p.worksheet?.ownStrokes ?? 0,
      strokes: p.worksheet?.strokesReceivedFinal ?? 0,
    }))
  if (players.length === 0) return null

  const done = (h: number) => players.every((p) => p.holes.get(h)?.completed)
  let complete = 0
  while (complete < n && done(complete + 1)) complete++
  let edge = 0
  for (const p of players) for (const [h, hr] of p.holes) if (hr.completed) edge = Math.max(edge, h)

  const story = buildFieldStory(db)
  const roundStory = story && story.roundNumber === focus.roundNumber ? story : null
  const phase: CallPhase =
    focus.preview || edge === 0
      ? 'preview'
      : complete >= n
        ? 'final'
        : complete >= 15
          ? 'closing'
          : complete >= 10
            ? 'back'
            : complete === 9
              ? 'turn'
              : complete >= 4
                ? 'front'
                : 'early'

  const ctx: Ctx = {
    db,
    detail,
    holes,
    n,
    players,
    complete,
    edge,
    story: roundStory,
    roundNumber: focus.roundNumber,
    course: courseRef(detail.course.name),
    courseFull: detail.course.name,
    mem: { heard: [], spent: new Set(), fired: [] },
    rand: Math.random,
  }
  const isFinale = phase === 'final' && roundsAfter(ctx).length === 0
  // Same test as tournamentOpener: the first round of the trip, nothing final yet.
  const firstRound = Math.min(...db.rounds.filter((r) => r.status !== 'abandoned').map((r) => r.round_number))
  const isOpener = phase === 'preview' && focus.roundNumber === firstRound && !db.rounds.some((r) => r.status === 'final')
  const label = isFinale
    ? 'Trip finale'
    : isOpener
      ? 'Trip opener, first tee'
      : phase === 'preview'
        ? `Round ${focus.roundNumber} · first-tee preview`
        : phase === 'final'
          ? `Round ${focus.roundNumber} · round wrap`
          : phase === 'turn'
            ? `Round ${focus.roundNumber} · the turn`
            : `Round ${focus.roundNumber} · live, through ${complete}`
  return {
    roundNumber: focus.roundNumber,
    phase,
    label,
    through: complete,
    script: (rand = Math.random) => compose(rand).lines,
    compose,
  }

  function compose(rand: () => number = Math.random, avoid: ReadonlySet<string> = new Set(), memory?: number | CallMemory): Composed {
    const mem: CallMemory = typeof memory === 'number' ? { since: memory } : (memory ?? {})
    const since = mem.since !== undefined && mem.since <= complete ? mem.since : undefined
    // A lead we heard only counts if the scores still say it: a corrected card kills the callback.
    const heard = (mem.heard ?? []).filter((x) => {
      if (x.through < 1 || x.through > complete) return false
      const b = board(ctx, x.through)
      return b.leaders.length === 1 && b.leaders[0].id === x.leaderId && b.gap === x.gap
    })
    ctx.mem = { since, heard, spent: new Set(mem.spent ?? []), fired: [], hostLast: !!mem.hostLast }
    ctx.rand = rand
    const used: string[] = []
    // Prefer a line whose template hasn't been heard lately; when a whole pool has, any will do.
    const pick: Pick = (xs) => {
      const fresh = xs.filter((x) => !avoid.has(signature(x)))
      const from = fresh.length > 0 ? fresh : xs
      const chosen = from[Math.min(from.length - 1, Math.floor(rand() * from.length))]
      // An empty choice ("no quip this time") isn't a template to avoid.
      if (xs.length > 1 && chosen) used.push(signature(chosen))
      return chosen
    }
    const lines = phase === 'preview' ? previewCall(ctx, pick) : phase === 'final' ? finalCall(ctx, pick) : liveCall(ctx, phase, pick)
    const spoken = lines.filter((l): l is string => !!l).map(forSpeech)
    const b = complete > 0 ? board(ctx, complete) : null
    const leader = b && b.leaders.length === 1 && b.gap > 0 ? b.leaders[0] : null
    // Remembered only when one line really said it: this leader, by this much, today.
    const says = (l: string) =>
      new RegExp(`\\b${leader!.first}\\b`).test(l) && saysLead(l) && !/week|championship|trip/i.test(l) && new RegExp(`\\b(${b!.gap}|${words(b!.gap)})\\b`, 'i').test(l)
    const lead = leader && phase !== 'preview' && spoken.some(says) ? { leaderId: leader.id, gap: b!.gap } : null
    return { lines: spoken, used, lead, spent: ctx.mem.fired }
  }
}

/**
 * A line's template, with the facts taken out: names, numbers and number words. Two calls that
 * used "X has taken zeros on N straight holes" share a signature whoever it was about.
 */
export function signature(line: string): string {
  return stripTags(line)
    .replace(/\$?\d+/g, '#')
    .replace(new RegExp(`\\b(${NUMBER_WORDS.join('|')})\\b`, 'gi'), '#')
    .replace(/\b[A-Z][a-z]+(?:'s)?/g, 'N')
    .toLowerCase()
    .slice(0, 120)
}

interface Ctx {
  db: Db
  detail: NonNullable<ReturnType<typeof buildRoundDetail>>
  holes: NonNullable<NonNullable<ReturnType<typeof buildRoundDetail>>['holes']>
  n: number
  players: Pl[]
  complete: number // holes the WHOLE group has finished
  edge: number // furthest hole anyone has finished
  story: StoryVM | null
  roundNumber: number
  course: string // "the Blue"
  courseFull: string // "Streamsong Blue"
  /** What the listener has heard; set by each compose. */
  mem: { since?: number; heard: HeardLead[]; spent: Set<string>; fired: string[]; hostLast?: boolean }
  /** The compose's dice, for whether the host comes in. */
  rand: () => number
}
type Pick = (xs: string[]) => string

// ── Facts ────────────────────────────────────────────────────────────────────

const pts = (p: Pl, from: number, to: number) => {
  let s = 0
  for (let h = from; h <= to; h++) s += p.holes.get(h)?.points ?? 0
  return s
}
const zerosIn = (p: Pl, from: number, to: number) => {
  let z = 0
  for (let h = from; h <= to; h++) {
    const hr = p.holes.get(h)
    if (hr?.completed && (hr.points ?? 0) === 0) z++
  }
  return z
}
const realBirdiesIn = (p: Pl, from: number, to: number) => {
  let k = 0
  for (let h = from; h <= to; h++) {
    const hr = p.holes.get(h)
    if (hr?.completed && hr.grossStrokes !== null && hr.grossStrokes - hr.par <= -1) k++
  }
  return k
}

/** Players ranked by points through `h`, best first, and the gap at the top. */
function board(c: Ctx, h: number) {
  const rows = c.players.map((p) => ({ p, s: pts(p, 1, h) })).sort((a, b) => b.s - a.s)
  const top = rows[0].s
  const leaders = rows.filter((r) => r.s === top).map((r) => r.p)
  const chaser = rows.find((r) => r.s < top)
  return { rows, leaders, top, gap: leaders.length > 1 || !chaser ? 0 : top - chaser.s, chaser: chaser?.p ?? null, spread: top - rows[rows.length - 1].s }
}

/** Later rounds still to play after this one. */
function roundsAfter(c: Ctx) {
  return c.db.rounds
    .filter((r) => r.round_number > c.roundNumber && (r.status === 'upcoming' || r.status === 'in_progress'))
    .sort((a, b) => a.round_number - b.round_number)
}

function teeYardage(c: Ctx, hole: number): number | null {
  const holeRow = c.db.holes.find((h) => h.course_id === c.detail.course.id && h.hole_number === hole)
  if (!holeRow) return null
  const rps = c.db.round_players.filter((rp) => rp.round_id === c.detail.round.id && rp.status === 'playing')
  const tally = new Map<string, number>()
  for (const rp of rps) tally.set(rp.tee_id, (tally.get(rp.tee_id) ?? 0) + 1)
  const tee = [...tally.entries()].sort((a, b) => b[1] - a[1])[0]?.[0]
  const y = c.db.hole_yardages.find((r) => r.hole_id === holeRow.id && r.tee_id === tee)
  return y?.yardage ?? null
}

// ── Segments ─────────────────────────────────────────────────────────────────

function openLine(c: Ctx, phase: CallPhase, pick: Pick): string {
  const left = c.n - c.complete
  const lastRound = roundsAfter(c).length === 0
  const pools: Record<string, string[]> = {
    early: [
      `[upbeat] We're underway on ${c.course}, and it's already getting interesting.`,
      `[warm] Good to be with you from ${c.course}. ${cap(words(c.complete))} down, ${words(left)} to play.`,
      `[wry] Early days on ${c.course}. Nobody has won anything yet, but a few people have already lost their swing.`,
      `[playful] Your early report from ${c.course}, where optimism is still running high.`,
      `[wry] It's early on ${c.course}, which means everybody still thinks this is going to be their day.`,
      `[energetic] An update from ${c.course}, where the group is through ${c.complete}.`,
      `Here's where things stand on ${c.course}, ${plural(c.complete, 'hole')} in.`,
      `The early read from ${c.course}, through ${c.complete}.`,
      `[wry] First report from ${c.course}. ${cap(plural(c.complete, 'hole'))} in, and the handicaps are already being questioned.`,
      `[upbeat] We're live on ${c.course}, through ${c.complete}. The scorecards are still clean. [chuckles] Mostly.`,
      `[warm] Greetings from ${c.course}, where the group is through ${c.complete} and the first-tee jitters are wearing off.`,
      `[playful] Checking in early from ${c.course}. Through ${c.complete}, and everyone is still pretending to have a plan.`,
      `[upbeat] Live from the dunes of ${c.course}, through ${c.complete}. Nobody has lost a ball yet. [teasing] Allegedly.`,
      `[upbeat] We're up and walking on ${c.course}, through ${c.complete}.`,
      `Your first look at ${c.course}, ${plural(c.complete, 'hole')} in.`,
      `Through ${c.complete} on ${c.course}. [wry] ${cap(words(left))} to go, and plenty of time to make a mess of it.`,
    ],
    front: [
      `[warm] Back with you on ${c.course}, through ${c.complete}.`,
      `[upbeat] Here's your update from the front nine of ${c.course}. The group is through ${c.complete}.`,
      `[building excitement] Checking in from ${c.course}, through the ${ordinalOf(c.complete)}, and folks, there's a golf tournament breaking out.`,
      `[confident] Front nine update from ${c.course}. ${cap(words(c.complete))} holes in, and we've got ourselves a story.`,
      `[wry] We're through ${c.complete} on ${c.course}, and the scorecards are starting to tell the truth.`,
      `[upbeat] Pull up a chair. We're through ${c.complete} on ${c.course}, and it's getting good.`,
      `[teasing] Your front nine report from ${c.course}, through ${c.complete}. Some of you will want to skip ahead.`,
      `[confident] Through ${c.complete} on ${c.course}. The pretenders are starting to separate from the contenders.`,
      `Here's where it stands on ${c.course}, through ${c.complete}.`,
      `[excited] An update from ${c.course}. The group has finished the ${ordinalOf(c.complete)}.`,
      `[energetic] Through ${c.complete} on ${c.course}, and the early nerves have turned into actual golf.`,
      `[upbeat] ${cap(words(c.complete))} holes in on ${c.course}. Time for a proper update.`,
      `[warm] Back on the air from ${c.course}, where the group has just walked off the ${ordinalOf(c.complete)} green.`,
      `[wry] Through ${c.complete} on ${c.course}. The sand is winning a few battles, the golfers are winning a few more.`,
      `Here's the front nine picture from ${c.course}, through ${c.complete}.`,
      `[excited] We pick it up on ${c.course}, through the ${ordinalOf(c.complete)}, and somebody is having a day.`,
      `Through ${c.complete} on ${c.course}. [chuckles] The scorecard never lies, but it does occasionally exaggerate.`,
      `The front nine at ${c.course}, through ${c.complete}. [playful] Let's see who showed up.`,
    ],
    turn: [
      `[upbeat] Nine down, nine to go on ${c.course}. Let's go to the tape on the front side.`,
      `[wry] The front nine at ${c.course} is in the books, and some of it should probably stay there.`,
      `[upbeat] That's the turn on ${c.course}. Here's the front nine.`,
      `[excited] Nine played on ${c.course}. A look back at the front side.`,
      `[upbeat] Nine holes down on ${c.course}. Let's run the front side back.`,
      `The front nine at ${c.course} is done. [chuckles] Some of you played it. Some of you survived it.`,
      `[playful] That's the turn at ${c.course}. Let's hand out the front nine report cards.`,
      `Front nine complete on ${c.course}. [teasing] Before anybody reloads, here's what happened.`,
      `[warm] We've reached the turn on ${c.course}, where the snacks are good and the scorecards are honest.`,
      `Nine in the books at ${c.course}. [wincing] Here's the damage.`,
      `[energetic] The turn on ${c.course}. A quick look back before the back nine.`,
      `[confident] Halfway through ${c.course}. Here's how the front nine played out.`,
    ],
    back: [
      `[upbeat] Into the back nine on ${c.course}, through ${c.complete}.`,
      `[serious] The back nine is where rounds go to live or die, and we're through ${c.complete} on ${c.course}.`,
      `Here's the latest from ${c.course}. [tense] ${cap(words(left))} holes to play, and the tension is real.`,
      `Back nine on ${c.course}, through ${c.complete}. [serious] This is where it gets serious.`,
      `[tense] We're deep into the back nine on ${c.course}, through ${c.complete}, and nobody is joking around anymore.`,
      `[wry] Through ${c.complete} on ${c.course}. The beers are getting warmer and the putts are getting longer.`,
      `[serious] Your back nine update from ${c.course}. ${cap(words(left))} to play, and every one of them matters.`,
      `Through ${c.complete} on ${c.course}. [wry] If you were saving your good golf for later, later is now.`,
      `[excited] An update from the back nine on ${c.course}, through ${c.complete}.`,
      `Through ${c.complete} on ${c.course}, ${words(left)} to play. Here's where it stands.`,
      `Back nine update from ${c.course}, through ${c.complete}. [tired] The legs are getting heavy, and so are the stakes.`,
      `Through ${c.complete} on ${c.course}. [building excitement] ${cap(words(left))} holes left, and somebody's about to make a move.`,
      `[wry] We're on the back side of ${c.course}, through ${c.complete}, and the walking is starting to show.`,
      `[serious] Through ${c.complete} on ${c.course}. This is when the good swings go quiet and the bad ones get loud.`,
      `[energetic] Checking in from the back nine at ${c.course}. ${cap(words(left))} to play.`,
      `[tense] Through ${c.complete} on ${c.course}, and the small talk has stopped.`,
      `[serious] The back nine on ${c.course}, through ${c.complete}. Every point counts double now. [chuckles] Not literally. Emotionally.`,
      `[tense] ${cap(words(left))} holes to play on ${c.course}, and the scoreboard is starting to matter.`,
      `Through ${c.complete} on ${c.course}. Here's the latest.`,
      `[upbeat] Back nine on ${c.course}, ${words(left)} to go. Here's how it looks.`,
    ],
    closing: [
      `[building excitement] Down the stretch they come on ${c.course}. ${cap(words(left))} to play.`,
      `${cap(words(left))} holes left on ${c.course}. [tense] Hands are shaking. Grips are tightening.`,
      `[tense] We're in the home stretch on ${c.course}. ${cap(words(left))} to play, and you can feel it.`,
      `[excited] It's crunch time on ${c.course}. ${cap(words(left))} to play. [laughs] Somebody get me a beer.`,
      `[tense] The finish line is in sight on ${c.course}. ${cap(words(left))} holes left, and nobody is safe.`,
      `${cap(words(left))} to play on ${c.course}. Here's where it stands.`,
      `[building excitement] Coming down the stretch on ${c.course}, ${words(left)} holes left.`,
      `${cap(plural(left, 'hole'))} left on ${c.course}. [wry] Nobody wants to be the story at dinner.`,
      `[serious] The end is near on ${c.course}. ${cap(words(left))} to play.`,
      `[tense] ${cap(words(left))} to go on ${c.course}, and the nerves have joined the group.`,
      `We're into the final stretch on ${c.course}, ${plural(left, 'hole')} to play. [serious] Every putt matters now.`,
      `[tense] Closing time on ${c.course}. ${cap(plural(left, 'hole'))} left, and there's real money on the line.`,
      `${cap(plural(left, 'hole'))} left on ${c.course}. [dramatic] Somebody is about to be a hero, somebody else a cautionary tale.`,
      `[tense] The finishing stretch on ${c.course}. ${cap(words(left))} to play, and nobody is talking.`,
      `${cap(plural(left, 'hole'))} to play on ${c.course}. Here's the picture.`,
      `[building excitement] Into the finish on ${c.course}, ${words(left)} to go.`,
    ],
  }
  const open = pick(pools[phase] ?? pools.front)
  return lastRound && (phase === 'back' || phase === 'closing') ? `${open} [serious] And remember, this is the last round of the trip.` : open
}

/** One finished hole as a broadcaster would call it, or '' when nothing on it is worth airtime. */
function holeCall(c: Ctx, h: number, pick: Pick): string {
  const boom = blowUps(c, h)[0]
  let text = holeAction(c, h, pick, !!boom)
  const on = ordinalOf(h)
  const par = c.holes.find((x) => x.holeNumber === h)?.par ?? 4
  // Closest to the pin on a par 3 (a hole in one has already made the joke).
  const win = par === 3 ? c.db.ctp_results.find((r) => r.round_id === c.detail.round.id && r.hole_number === h && r.player_id) : undefined
  const wp = win ? c.players.find((p) => p.id === win.player_id) : undefined
  if (wp && !/hole in one/i.test(text))
    text = text
      ? `${text} ${pick([`[upbeat] ${wp.first} wins closest to the pin there.`, `[excited] Closest to the pin goes to ${wp.first}.`, `[confident] ${wp.first} sticks it closest. That one gets paid later.`, `[upbeat] And ${wp.first} takes closest to the pin.`, `[playful] Closest to the pin goes to ${wp.first}. That gets settled up tonight.`, `[energetic] ${wp.first} is closest to the pin on that one.`, `Closest to the pin there belongs to ${wp.first}.`, `[upbeat] And the pin money goes to ${wp.first}.`])}`
      : pick([`[upbeat] ${wp.first} wins closest to the pin on the ${on}.`, `Closest to the pin on the ${on} goes to ${wp.first}. [wry] Otherwise, nothing to see.`, `[confident] ${wp.first} sticks it closest on the ${on}. That's the headline from a quiet hole.`, `[wry] The ${on} was quiet, except for ${wp.first}, who takes closest to the pin.`, `[upbeat] Not much on the ${on}, but ${wp.first} is closest to the pin.`, `[upbeat] ${wp.first} takes closest to the pin on the ${on}. That's the news.`, `On the ${on}, closest to the pin goes to ${wp.first}. [dry] And that's about it.`])
  // A blow-up: four over par or worse, gross. A zero is a zero, but a 9 is a story.
  if (boom) {
    const g = boom.gross
    const line = pick([
      `[wincing] ${boom.p.first} made ${an(g)} ${g} on the par-${par} ${on}. [chuckles] We counted twice.`,
      `[incredulous] ${cap(an(g))} ${g} for ${boom.p.first} on the ${on}. [dry] That is not a typo.`,
      `[wincing] The ${on} took ${g} shots out of ${boom.p.first}. Moving on quickly.`,
      `[sympathetic] And spare a thought for ${boom.p.first}: ${an(g)} ${g} on the par-${par} ${on}.`,
      `[wincing] ${boom.p.first} needed ${g} on the par-${par} ${on}. [dry] It felt like more.`,
      `[wincing] Disaster for ${boom.p.first} on the ${on}: ${an(g)} ${g}.`,
      `[sympathetic] ${boom.p.first} is going to want to forget the ${on}. ${cap(an(g))} ${g}.`,
      `The scorecard says ${g} for ${boom.p.first} on the ${on}. [sarcastic] The scorecard is not lying.`,
    ])
    text = text ? `${text} ${line}` : line
  }
  return text
}

const an = (n: number) => (n === 8 || n === 11 || n === 18 || (n >= 80 && n < 90) ? 'an' : 'a')

/** Players who went four over par or worse (gross, holed out) on a hole, worst first. */
function blowUps(c: Ctx, h: number): { p: Pl; gross: number; over: number }[] {
  const out: { p: Pl; gross: number; over: number }[] = []
  for (const p of c.players) {
    const hr = p.holes.get(h)
    if (hr?.completed && !hr.pickedUp && hr.grossStrokes !== null && hr.grossStrokes - hr.par >= 4) out.push({ p, gross: hr.grossStrokes, over: hr.grossStrokes - hr.par })
  }
  return out.sort((a, b) => b.over - a.over)
}

function holeAction(c: Ctx, h: number, pick: Pick, skipZeros = false): string {
  const on = ordinalOf(h)
  const now = board(c, h)
  const prev = h > 1 ? board(c, h - 1) : null
  const rows = c.players.map((p) => ({ p, pts: p.holes.get(h)?.points ?? 0, kind: shotOf(p.holes.get(h)) })).sort((a, b) => b.pts - a.pts)
  const best = rows[0]
  const outright = rows.length > 1 && rows[1].pts < best.pts
  const made = (r: (typeof rows)[number]) => (r.kind && r.kind !== 'blank' ? SHOT[r.kind].noun : r.pts === 2 ? 'a net par' : r.pts === 1 ? 'a net bogey' : 'a zero')
  const soleNow = now.leaders.length === 1 ? now.leaders[0] : null
  const soleBefore = prev && prev.leaders.length === 1 ? prev.leaders[0] : null
  const zeros = rows.filter((r) => r.pts === 0).map((r) => r.p)
  const lead = soleNow ? `${soleNow.first} leads by ${now.gap}` : `${listOf(now.leaders.map((p) => p.first))} share the lead`

  // A hole in one outranks everything else that happened on the hole. The announcer loses it.
  const ace = rows.find((r) => r.kind === 'ace')
  if (ace) {
    const par = c.holes.find((x) => x.holeNumber === h)?.par ?? 3
    const a = ace.p.first
    const ctp = par === 3 ? pick([' [chuckles] Safe to say that wins closest to the pin.', ' [playful] And yes, that counts as closest to the pin.', ' [laughs] Closest to the pin? Try in the pin.', '']) : ''
    return `${pick([
      `[shouting] Stop everything. Stop everything! ${a} has made a hole in one on the ${on}! A hole in one! One swing, one ball, bottom of the cup!`,
      `[awestruck] Oh my goodness. [shouting] Oh my goodness! ${a} just made a hole in one on the ${on}! It's in the hole! It is in the hole!`,
      `[incredulous] Are you kidding me? ${a}! A hole in one on the par-${par} ${on}! I have seen it all now. [shouting] An ace! At the Board of Directors Classic!`,
      `[awestruck] You are not going to believe this. ${a}. The ${on}. One shot. [shouting] A hole in one! Pandemonium at Streamsong!`,
      `[shouting] It's in! It's in the hole! ${a} with a hole in one on the ${on}! [excited] Ladies and gentlemen, we have just witnessed history!`,
      `[incredulous] No. No way. [shouting] No way! ${a} has holed it from the tee on the ${on}! A hole in one! [breathless] I need to sit down.`,
      `[shouting] Call it in, call everyone! ${a}, a hole in one on the par-${par} ${on}! Unbelievable! Absolutely unbelievable!`,
    ])}${ctp} ${pick([`[laughs] The drinks tonight are on ${a}. Those are the rules.`, `[playful] ${a} is buying tonight. That is not a suggestion.`, `[excited] Frame the ball. Frame the card. Frame ${a}.`, `[laughs] Nobody in this group is ever going to hear the end of it.`])} ${pick(['[casually] Oh, and', '[excited] For the record,', '[casually] Almost forgot, there is a tournament on:'])} ${lead}.`
  }
  // A true eagle is the next loudest thing: the shot first, then what it did to the board.
  const big = rows.find((r) => r.kind === 'eagle' || r.kind === 'albatross')
  if (big) {
    const par = c.holes.find((x) => x.holeNumber === h)?.par ?? 5
    const k = big.kind === 'albatross' ? 'albatross' : 'eagle'
    const e = big.p.first
    const alone = rows.length > 2 && rows.every((r) => r.p.id === big.p.id || r.pts === 0) ? ` [wry] The other ${words(rows.length - 1)} took zeros.` : ''
    const before = prev ? prev.gap : 0
    const tail =
      soleNow && prev && soleNow.id !== soleBefore?.id
        ? soleNow.id === big.p.id
          ? `[excited] And with it, the lead: ${soleNow.first} is ${now.gap} in front.`
          : `${soleNow.first} leads by ${now.gap} now.`
        : !soleNow
          ? `${lead}.`
          : soleNow.id === big.p.id
            ? now.gap > before && before > 0
              ? `The lead goes from ${before} to ${now.gap}.`
              : `${lead}.`
            : now.gap < before
              ? `That cuts ${soleNow.first}'s lead to ${now.gap}.`
              : `${soleNow.first} still leads by ${now.gap}.`
    return `${pick([
      `[excited] Stop everything. ${e} just made a true ${k} on the par-${par} ${on}! [confident] No strokes. No asterisk.`,
      `[excited] Big news from the ${on}: ${e} with a true ${k}! Somebody get a photo of that scorecard.`,
      `[incredulous] Did that just happen? [excited] ${e}, a true ${k} on the par-${par} ${on}! Not net. A true one.`,
      `[excited] ${e} has made a true ${k} on the ${on}! [laughs] The drinks are on ${e}. That's the rule now.`,
      `[shouting] ${cap(k)}! A true ${k}! ${e}, on the par-${par} ${on}! [chuckles] The handicap committee has been notified.`,
      `[incredulous] You have to be kidding. ${e}, a true ${k} on the par-${par} ${on}! [laughs] Nobody gave ${e} a stroke for that.`,
      `[excited] Get the camera out. ${e} has just made a true ${k} on the ${on}!`,
      `[excited] A true ${k} on the ${on} for ${e}! [laughs] That is not supposed to happen in this group.`,
    ])}${alone} ${tail}`
  }
  if (best.pts === 0)
    return pick([
      `[wincing] The ${on} beat everybody. ${cap(words(rows.length))} players, zero points. ${lead}.`,
      `[laughs] Carnage on the ${on}. Nobody scored. ${lead}.`,
      `[dry] The ${on} won. Zeros for the whole group. ${lead}.`,
      `[sympathetic] Nobody wants to talk about the ${on}. Zeros across the board. ${lead}.`,
      `[sarcastic] A clean sweep for the golf course on the ${on}. ${lead}.`,
    ])
  const mine = (p: Pl) => made(rows.find((r) => r.p.id === p.id)!)
  if (h === 1) {
    return soleNow
      ? pick([
          `[upbeat] ${soleNow.first} is out of the gate first: ${mine(soleNow)} on the 1st, and an early lead of ${now.gap}.`,
          `[confident] First blood to ${soleNow.first}, with ${mine(soleNow)} on the 1st.`,
          `[energetic] ${soleNow.first} wins the 1st with ${mine(soleNow)}. One hole, one leader.`, `[confident] ${soleNow.first} strikes first with ${mine(soleNow)} on the opening hole.`, `[upbeat] An early statement from ${soleNow.first}: ${mine(soleNow)} on the 1st.`,
        ])
      : pick([
          `[upbeat] ${listOf(now.leaders.map((p) => p.first))} share the lead after the 1st.`,
          `[excited] After one, ${listOf(now.leaders.map((p) => p.first))} are level at the top.`,
          `[energetic] Nobody gets away on the 1st. ${listOf(now.leaders.map((p) => p.first))} share the lead.`, `[upbeat] No separation after the 1st. ${listOf(now.leaders.map((p) => p.first))} are level in front.`,
        ])
  }
  if (soleNow && prev && soleNow.id !== soleBefore?.id) {
    return soleBefore
      ? pick([
          `[excited] We have a new leader. ${soleNow.first} goes past ${soleBefore.first} on the ${on} with ${mine(soleNow)}, and leads by ${now.gap}.`,
          `[building excitement] Lead change on the ${on}. ${soleNow.first} makes ${mine(soleNow)}, ${soleBefore.first} makes ${mine(soleBefore)}, and ${soleNow.first} is ${now.gap} in front.`,
          `[excited] ${soleBefore.first} has been caught and passed. ${soleNow.first} takes over on the ${on}, ${now.gap} ahead.`,
          `[dramatic] Changing of the guard on the ${on}: ${soleNow.first} in front by ${now.gap}, ${soleBefore.first} looking for answers.`, `[confident] ${soleNow.first} has the lead now, ${now.gap} clear. ${soleBefore.first} gave it up on the ${on}.`, `[excited] There's a new name at the top. ${soleNow.first} takes the lead from ${soleBefore.first} on the ${on}, ${now.gap} in front.`, `[building excitement] The ${on} flips it. ${soleNow.first} leads by ${now.gap}, and ${soleBefore.first} is doing the chasing now.`,
        ])
      : pick([
          `[excited] ${soleNow.first} breaks the tie on the ${on} with ${mine(soleNow)}, and leads by ${now.gap}.`,
          `[building excitement] The deadlock is over. ${soleNow.first} makes ${mine(soleNow)} on the ${on} to go ${now.gap} in front.`,
          `[excited] Somebody finally blinked. ${soleNow.first} takes the lead on the ${on}, ${now.gap} clear.`,
          `[confident] ${soleNow.first} gets separation on the ${on}: ${mine(soleNow)}, and a lead of ${now.gap}.`, `[excited] No more sharing. ${soleNow.first} goes ${now.gap} clear on the ${on} with ${mine(soleNow)}.`, `[excited] ${soleNow.first} has the lead alone after ${mine(soleNow)} on the ${on}, ${words(now.gap)} in front.`, `[building excitement] The tie's broken on the ${on}. ${soleNow.first} did it, and leads by ${now.gap}.`,
        ])
  }
  if (!soleNow && soleBefore) {
    const catchers = now.leaders.filter((p) => p.id !== soleBefore.id)
    // Gone past, not caught: the old leader isn't even in the tie.
    if (catchers.length === now.leaders.length)
      return pick([
        `[excited] ${listOf(catchers.map((p) => p.first))} both go past ${soleBefore.first} on the ${on} and share the lead.`,
        `[tense] ${soleBefore.first} makes ${mine(soleBefore)} on the ${on} and loses the lead. ${listOf(catchers.map((p) => p.first))} share it now.`,
        `[building excitement] New names at the top after the ${on}: ${listOf(catchers.map((p) => p.first))}, level, with ${soleBefore.first} looking up at them.`,
      ].map((l) => (catchers.length === 2 ? l : l.replace(' both go past', ' all go past'))))
    return pick([
      `[excited] ${listOf(catchers.map((p) => p.first))} ${catchers.length === 1 ? 'has' : 'have'} caught ${soleBefore.first} on the ${on}. All square at the top.`,
      `[tense] The lead is gone. ${soleBefore.first} makes ${mine(soleBefore)} on the ${on}, and ${listOf(catchers.map((p) => p.first))} ${catchers.length === 1 ? 'pulls' : 'pull'} level.`,
      `[excited] We're tied. ${listOf(catchers.map((p) => p.first))} ${catchers.length === 1 ? 'draws' : 'draw'} level with ${soleBefore.first} on the ${on}.`, `[dramatic] So much for ${soleBefore.first}'s lead. It's all square after the ${on}, with ${listOf(catchers.map((p) => p.first))} right there.`, `[building excitement] It's a tie at the top after the ${on}. ${soleBefore.first} couldn't hold off ${listOf(catchers.map((p) => p.first))}.`,
    ])
  }
  const was = prev ? prev.gap : 0
  // A pick-up is a zero, but it is said as what it was.
  if (soleNow && zeros.some((p) => p.id === soleNow.id) && now.gap < was && soleNow.holes.get(h)?.pickedUp)
    return pick([
      `[wincing] ${soleNow.first} picks up on the ${on}, and the lead is down to ${now.gap}.`,
      `[dry] The leader picks up on the ${on}. ${soleNow.first}'s lead goes from ${was} to ${now.gap}.`,
      `[sarcastic] ${soleNow.first} puts the ball in the pocket on the ${on}. The lead's down to ${now.gap}.`,
    ])
  if (soleNow && zeros.some((p) => p.id === soleNow.id) && now.gap < was)
    return pick([
      `[tense] A crack in the armor. ${soleNow.first} takes a zero on the ${on}, and the lead is down to ${now.gap}.`,
      `[sympathetic] ${soleNow.first} gives some back: a zero on the ${on}. The lead shrinks from ${was} to ${now.gap}.`,
      `[building excitement] The door is open. ${soleNow.first} takes a zero on the ${on}, and it's a ${now.gap}-point game.`,
      `[tense] ${soleNow.first} blinks on the ${on}. No points, and the lead's down to ${now.gap}.`, `[dramatic] Trouble for the leader. ${soleNow.first} comes up empty on the ${on}, and the gap is ${now.gap}.`, `[sympathetic] ${soleNow.first} leaves the ${on} with nothing. The lead's down to ${now.gap}.`, `[tense] A stumble from ${soleNow.first} on the ${on}: a zero, and the lead drops from ${was} to ${now.gap}.`,
    ])
  if (outright && best.pts >= 3) {
    const tail = !soleNow
      ? `${lead}.`
      : best.p.id === soleNow.id
        ? now.gap > was
          ? `The lead grows to ${now.gap}.`
          : `${lead}.`
        : now.gap < was
          ? `That cuts ${soleNow.first}'s lead to ${now.gap}.`
          : `${soleNow.first} still leads by ${now.gap}.`
    return `${pick([
      `[confident] ${best.p.first} wins the ${on} outright with ${made(best)}.`,
      `[impressed] The ${on} belongs to ${best.p.first}: ${made(best)}, best in the group.`,
      `[confident] ${best.p.first} takes the ${on} with ${made(best)}. Nobody else could match it.`,
      `[upbeat] ${cap(made(best))} for ${best.p.first} on the ${on}, and that wins the hole.`,
      `[impressed] Nice hole from ${best.p.first} on the ${on}: ${made(best)}.`, `[confident] ${best.p.first} was the only one to solve the ${on}: ${made(best)}.`, `[energetic] Hole to ${best.p.first}. ${cap(made(best))} on the ${on}.`, `[upbeat] ${best.p.first} owns the ${on} with ${made(best)}.`, `[upbeat] Best score on the ${on} belongs to ${best.p.first}: ${made(best)}.`,
    ])} ${tail}`
  }
  if (soleNow && Math.abs(now.gap - was) >= 2)
    return now.gap > was
      ? pick([`[confident] ${soleNow.first} stretches it on the ${on}. The lead goes from ${was} to ${now.gap}.`, `[excited] More breathing room for ${soleNow.first} after the ${on}: ${now.gap} clear, up from ${was}.`, `[confident] ${soleNow.first} pulls away a little on the ${on}. It's ${now.gap} now.`, `[energetic] The gap widens on the ${on}. ${soleNow.first} leads by ${now.gap} now, up from ${was}.`, `[upbeat] ${soleNow.first} adds to the lead on the ${on}. It was ${was}. Now it's ${now.gap}.`])
      : pick([`[building excitement] The chase is on. ${soleNow.first}'s lead is cut from ${was} to ${now.gap} on the ${on}.`, `[excited] ${soleNow.first}'s cushion shrinks on the ${on}, from ${was} to ${now.gap}.`, `[tense] Things tighten up on the ${on}. ${soleNow.first} leads by ${now.gap}, down from ${was}.`, `[energetic] ${soleNow.first}'s lead takes a hit on the ${on}, from ${was} down to ${now.gap}.`, `[tense] A little pressure now. The lead goes from ${was} to ${now.gap} on the ${on}.`])
  const pickups = zeros.filter((p) => p.holes.get(h)?.pickedUp)
  if (!skipZeros && zeros.length > 0 && zeros.length < rows.length && pickups.length === zeros.length)
    return pick([
      `[dry] ${listOf(pickups.map((p) => p.first))} ${pickups.length === 1 ? 'picks up' : 'pick up'} on the ${on}. ${lead}.`,
      `[chuckles] Nothing for ${listOf(pickups.map((p) => p.first))} on the ${on}: ball in the pocket. ${lead}.`,
      `[matter-of-fact] ${listOf(pickups.map((p) => p.first))} ${pickups.length === 1 ? 'picks up' : 'pick up'} at the ${on}. ${lead}.`,
    ])
  if (!skipZeros && zeros.length > 0 && zeros.length < rows.length)
    return pick([
      `[wincing] ${listOf(zeros.map((p) => p.first))} ${zeros.length === 1 ? 'takes a zero' : 'take zeros'} on the ${on}. ${lead}.`,
      `[dry] A zero on the ${on} for ${listOf(zeros.map((p) => p.first))}. ${lead}.`,
      `[sympathetic] The ${on} bites ${listOf(zeros.map((p) => p.first))}. No points. ${lead}.`, `[matter-of-fact] Nothing on the ${on} for ${listOf(zeros.map((p) => p.first))}. ${lead}.`, `[wincing] ${listOf(zeros.map((p) => p.first))} ${zeros.length === 1 ? 'walks' : 'walk'} off the ${on} empty-handed. ${lead}.`,
    ])
  return ''
}

function storyLine(e: StoryEntry): string {
  const text = e.segs.map((s) => s.text).join('').trim()
  if (e.kind === 'turn') return e.scoreline ? `[upbeat] At the turn, it's ${e.scoreline}.` : ''
  if (e.kind === 'partial') return `On the ${e.label}, ${text.replace(/ in([:.]) ?/, ' are in. ')}`
  const where = e.label.includes('–') ? `From the ${e.label.replace('–', ' to the ')}` : `On the ${e.label}`
  // "The hole that broke it open: …" already has its own colon.
  return text.includes(':') ? `${where}. ${text}` : `${where}: ${text}`
}

/** The front nine (at the turn) or the last nine holes (from the 12th on). */
function stretchReview(c: Ctx, phase: CallPhase, pick: Pick): string[] {
  const from = phase === 'turn' ? 1 : c.complete - 8
  const to = c.complete
  if (phase !== 'turn' && c.complete < 12) return []
  const span = phase === 'turn' ? 'On the front nine' : 'Over the last nine holes'
  const rows = c.players.map((p) => ({ p, s: pts(p, from, to), z: zerosIn(p, from, to), b: realBirdiesIn(p, from, to) })).sort((a, b) => b.s - a.s)
  const hot = rows.filter((r) => r.s === rows[0].s)
  const cold = rows[rows.length - 1]
  const lines: string[] = []
  if (hot.length === 1) {
    lines.push(
      pick([
        `[impressed] ${span}, ${hot[0].p.first} has been the best player on property, with ${hot[0].s} points.`,
        `[confident] ${span}, nobody has been better than ${hot[0].p.first}: ${hot[0].s} points.`,
        `${span}, ${hot[0].p.first} leads the way with ${hot[0].s} points. [chuckles] Somebody check that scorecard.`,
        `[excited] ${span}, ${hot[0].p.first} has been the hottest player out here, with ${hot[0].s} points.`,
        `${span}, ${hot[0].p.first} has piled up ${hot[0].s} points.${rows[0].s - rows[1].s >= 3 ? ' [impressed] Nobody else is close to that pace.' : ''}`,
        `[impressed] ${span}, ${hot[0].p.first} has been playing a different golf course. ${hot[0].s} points.`,
        `[excited] ${span}, ${hot[0].p.first} has the most points, ${hot[0].s}.`,
        `[confident] ${span}, the pace-setter has been ${hot[0].p.first}, with ${hot[0].s} points.`,
        `[excited] ${span}, ${hot[0].p.first} has been the one to watch, with ${hot[0].s} points.`,
        `[confident] ${span}, ${hot[0].p.first} has done the damage: ${hot[0].s} points.`,
        `[impressed] ${span}, ${hot[0].p.first} has been dialed in: ${hot[0].s} points.`,
        `${span}, ${hot[0].s} points for ${hot[0].p.first}. [impressed] Best in the group.`,
        `[impressed] ${span}, ${hot[0].p.first} has been the class of the field with ${hot[0].s} points.`,
        `[wry] ${span}, ${hot[0].p.first} has ${hot[0].s} points and the rest of the group's full attention.`,
        `[excited] ${span}, the hot hand belongs to ${hot[0].p.first}: ${hot[0].s} points.`,
        `${span}, ${hot[0].p.first} has outscored everybody, with ${hot[0].s} points.`,
        `[impressed] ${span}, ${hot[0].p.first} has been making it look easy. ${hot[0].s} points.`,
      ]),
    )
  } else {
    lines.push(
      pick([
        `${span}, ${listOf(hot.map((r) => r.p.first))} have shared the honors with ${hot[0].s} points each.`,
        `[building excitement] ${span}, it's a dead heat between ${listOf(hot.map((r) => r.p.first))}, ${hot[0].s} points apiece.`,
        `[energetic] ${span}, ${listOf(hot.map((r) => r.p.first))} can't be separated: ${hot[0].s} points each.`,
        `${span}, ${listOf(hot.map((r) => r.p.first))} are on ${hot[0].s} each. [chuckles] Matching outfits next.`,
        `${span}, a share of the honors for ${listOf(hot.map((r) => r.p.first))}, ${hot[0].s} apiece. [tense] Nobody blink.`,
        `${span}, ${listOf(hot.map((r) => r.p.first))} have matched each other, ${hot[0].s} points apiece.`,
        `[upbeat] ${span}, the honors are split: ${listOf(hot.map((r) => r.p.first))}, ${hot[0].s} each.`,
        `[confident] ${span}, ${listOf(hot.map((r) => r.p.first))} are stride for stride, ${hot[0].s} points each.`,
        `[excited] ${span}, nothing between ${listOf(hot.map((r) => r.p.first))}. ${hot[0].s} apiece.`,
        `${span}, ${listOf(hot.map((r) => r.p.first))} are tied at the top with ${hot[0].s}.`,
      ]),
    )
  }
  // The birdies come before the last-place line: "That includes three true birdies" is about the
  // leader, and read after it, it sounded like last place had made them.
  const birdieMan = rows.filter((r) => r.b >= 2).sort((a, b) => b.b - a.b)[0]
  if (birdieMan) {
    lines.push(
      hot.length === 1 && birdieMan.p.id === hot[0].p.id
        ? pick([
            `[impressed] That includes ${words(birdieMan.b)} true birdies. [chuckles] Actual birdies. On the card.`,
            `[impressed] ${cap(words(birdieMan.b))} of those were true birdies. No strokes needed.`,
            `[impressed] And ${words(birdieMan.b)} true birdies in there. [chuckles] The handicap committee has been notified.`,
            `[impressed] ${cap(words(birdieMan.b))} true birdies in there, too. [teasing] Sandbaggers, take note.`,
            `[playful] That includes ${words(birdieMan.b)} true birdies, which, for this group, is basically witchcraft.`,
            `That includes ${words(birdieMan.b)} true birdies.`,
            `[confident] Including ${words(birdieMan.b)} true birdies. No help from the handicap.`,
            `[impressed] ${cap(words(birdieMan.b))} true birdies in that haul. No strokes involved.`,
            `[excited] And ${words(birdieMan.b)} of them true birdies. Somebody frame the card.`,
            `[impressed] ${cap(words(birdieMan.b))} true birdies in there. [wry] That's not sandbagging, that's just golf.`,
            `Including ${words(birdieMan.b)} true birdies.`,
          ])
        : pick([
            `[impressed] ${birdieMan.p.first} has ${words(birdieMan.b)} true birdies in that stretch. [chuckles] Actual birdies. On the card.`,
            `[impressed] ${birdieMan.p.first} has made ${words(birdieMan.b)} true birdies in that stretch. [teasing] Somebody check the handicap.`,
            `[impressed] ${birdieMan.p.first} has ${words(birdieMan.b)} true birdies in that stretch. [teasing] Somebody revisit that index.`,
            `[confident] ${birdieMan.p.first} has made ${words(birdieMan.b)} true birdies over that stretch. [chuckles] No help needed.`,
            `[impressed] ${cap(words(birdieMan.b))} true birdies for ${birdieMan.p.first} in that stretch. No strokes required.`,
            `[impressed] ${birdieMan.p.first} has ${words(birdieMan.b)} true birdies over that stretch. [chuckles] The index is looking nervous.`,
            `[energetic] ${birdieMan.p.first} made ${words(birdieMan.b)} true birdies in that stretch.`,
          ]),
    )
  }
  if (cold.s < rows[0].s && !hot.includes(cold)) {
    const z = cold.z >= 3 ? `, including ${words(cold.z)} zeros` : ''
    const quip = cold.z >= 3 ? pick([
            ` [laughs] Somebody get ${cold.p.first} a drink.`,
            ` [chuckles] ${cold.p.first} would like to speak to a manager.`,
            ' [wincing] It has not been pretty.',
            ` [chuckles] ${cold.p.first} has been searching for answers, and also golf balls.`,
            ' [dry] We will not be showing the highlights.',
            ` [wry] The good news for ${cold.p.first}: it can't get much worse. The bad news: it has before.`,
            ` [laughs] ${cold.p.first} is considering a career in tennis.`,
            ` [sympathetic] ${cold.p.first} is now playing for the stories.`,
            ` [sympathetic] Somebody check on ${cold.p.first}.`,
            ` [chuckles] ${cold.p.first} has seen more sand than a beach towel.`,
            ' [dry] The swing coach has been notified.',
            ` [wry] ${cold.p.first} is hoping the next nine has a sense of humor.`,
            ` [mock serious] A moment of silence for ${cold.p.first}'s scorecard.`,
            ` [sarcastic] ${cold.p.first} would like the record to show the greens are very fast.`,
            '',
          ]) : ''
    lines.push(
      phase === 'turn'
        ? `${cold.p.first} brought up the rear with ${cold.s}${z}.${quip}`
        : `${cold.p.first} has ${cold.s} in that stretch${z}.${quip}`,
    )
  }
  if (phase === 'turn') {
    const b = board(c, 9)
    const board9 = b.rows.map((r) => `${r.p.first} ${r.s}`).join(', ')
    lines.push(pick([`[upbeat] At the turn, it's ${board9}.`, `[excited] The board at the turn: ${board9}.`, `[confident] At the halfway mark: ${board9}.`, `[energetic] Your halftime scores: ${board9}. [wry] Some of those are better than others.`, `[upbeat] Scores at the turn: ${board9}.`, `[excited] Halfway home, it's ${board9}.`, `The front nine totals: ${board9}.`, `[confident] Nine down, and the board reads ${board9}.`]))
  }
  return lines
}

/** The turn as a halftime show: the play of the front nine, report cards, and who needs a back nine. */
function halftime(c: Ctx, pick: Pick): string[] {
  const out: string[] = []
  // Play of the front nine.
  const RANK: Record<string, number> = { ace: 300, albatross: 120, eagle: 100, birdieNetEagle: 50, netEagle: 40 }
  let best: { p: Pl; hole: number; kind: string; rank: number } | null = null
  for (const p of c.players)
    for (let h = 1; h <= 9; h++) {
      const kind = shotOf(p.holes.get(h))
      const rank = kind ? (RANK[kind] ?? 0) + (p.holes.get(h)?.points ?? 0) : 0
      if (kind && rank >= 40 && (!best || rank > best.rank)) best = { p, hole: h, kind, rank }
    }
  if (best) {
    const par = c.holes.find((x) => x.holeNumber === best!.hole)?.par ?? 4
    out.push(
      `${pick(['[excited] Play of the front nine:', '[upbeat] Highlight of the half:', '[upbeat] Best shot of the front side:', '[warm] Your halftime highlight:', '[impressed] The one from the front nine worth a replay:', '[excited] Shot of the half:', '[upbeat] The best moment of the front nine:'])} ${best.p.first}, ${SHOT[best.kind].noun} on the par-${par} ${ordinalOf(best.hole)}.${pick([' [chuckles] Roll that one again.', ' [playful] That will play at dinner.', ' [confident] Still the shot to beat.', ' [energetic] Nothing else on the front came close.', ' [playful] The back nine has something to live up to.', ''])}`,
    )
  }
  // Report cards: net par for nine holes is 18 points. Kyle reads them when he's in the booth.
  const b = board(c, 9)
  out.push(...reportCards(c, pick, b.rows, 9, 'front'))
  // The one who needs the back nine most.
  const last = b.rows[b.rows.length - 1]
  if (b.spread >= 8 && c.players.length > 2 && !b.leaders.includes(last.p))
    out.push(
      pick([
        `[sympathetic] ${last.p.first} is ${b.spread} back and needs the back nine of a lifetime. [chuckles] Or a very good dinner.`,
        `[sympathetic] ${last.p.first}, ${b.spread} behind, is going to need some help. [chuckles] A lot of help.`,
        `[wry] Down ${b.spread} at the half, ${last.p.first} is playing for pride now. [chuckles] And closest to the pin.`,
        `[serious] ${cap(words(b.spread))} back at the turn for ${last.p.first}. [dramatic] The comeback starts on the 10th, or it doesn't start.`,
        `[matter-of-fact] ${last.p.first} trails by ${b.spread}. Mathematically alive. [chuckles] Emotionally, less so.`,
        `[sympathetic] ${last.p.first} is ${b.spread} behind and running out of golf course.`,
      ]),
    )
  return out
}

/** One or two of the best side stories, never the same player twice. */
function colorNotes(c: Ctx, pick: Pick, max: number): string[] {
  const notes: { who: string; rank: number; text: string }[] = []
  const h = c.complete
  for (const p of c.players) {
    // A run of zeros, live right now.
    let zr = 0
    while (zr < h && (p.holes.get(h - zr)?.points ?? 1) === 0) zr++
    if (zr >= 2) {
      notes.push({
        who: p.id,
        rank: 6 + zr,
        text: pick([
          `[sympathetic] ${p.first} has taken zeros on ${words(zr)} straight holes. [mock serious] Thoughts and prayers.`,
          `[wincing] That's ${words(zr)} zeros in a row for ${p.first}. [chuckles] The walk to the next tee has gone very quiet.`,
          `[wincing] ${p.first} has blanked ${words(zr)} straight. [laughs] Someone hide the sharp objects.`,
          `[sarcastic] ${cap(words(zr))} straight zeros for ${p.first}. At this point the scorecard is just a suggestion.`,
          `[wincing] ${p.first} has gone ${words(zr)} holes without a point. [mock serious] Search parties have been organized.`,
          `[matter-of-fact] ${cap(words(zr))} holes, zero points for ${p.first}. [laughs] Somebody file a missing persons report.`,
          `[sympathetic] That's ${words(zr)} in a row with nothing for ${p.first}. [chuckles] Even the birds have stopped chirping.`,
          `[matter-of-fact] ${p.first} has gone ${words(zr)} straight holes without a point.`,
          `[wincing] ${cap(words(zr))} zeros in a row now for ${p.first}.`,
          `[sympathetic] ${p.first} is looking for a point after ${words(zr)} straight zeros.`,
          `[wincing] ${p.first} has come up empty on ${words(zr)} straight. [wry] The golf gods are not answering.`,
          `[sarcastic] ${cap(words(zr))} straight zeros for ${p.first}. [chuckles] Somebody find the lost swing.`,
          `[wry] ${p.first} is in a ${words(zr)}-hole drought. Rain dance recommended.`,
          `[sympathetic] Nothing for ${p.first} on the last ${words(zr)} holes. The card has gone quiet.`,
          `[wincing] ${p.first} has posted zeros on ${words(zr)} straight. [dry] A rough patch, to put it kindly.`,
          `[measured] ${cap(words(zr))} holes, no points for ${p.first}. [wry] The bounce-back is due. Overdue, really.`,
          `[wry] ${p.first} hasn't scored in ${words(zr)} holes. The group is pretending not to notice.`,
          `[measured] ${p.first} has gone ${words(zr)} straight without a point.`,
          `[matter-of-fact] No points for ${p.first} over the last ${words(zr)} holes.`,
          `[sympathetic] ${p.first} has ${words(zr)} zeros in a row and needs a point.`,
        ]),
      })
    }
    // No zero at all, deep into the round.
    const zeros = zerosIn(p, 1, h)
    if (zeros === 0 && h >= 8) {
      notes.push({
        who: p.id,
        rank: 7,
        text: pick([
          `[impressed] ${p.first} has not taken a single zero all day. [confident] Not one. Through ${h}.`,
          `[impressed] Through ${h}, ${p.first} has put a point on the board on every single hole. Every one.`,
          `[excited] Zero zeros for ${p.first} through ${h}. That's the stat of the day.`,
          `[confident] ${p.first} hasn't blanked a hole all day. Steady as a metronome.`,
          `[impressed] Through ${h}, not one zero for ${p.first}. [chuckles] Somebody check ${p.first}'s pockets for a lucky charm.`,
          `[upbeat] ${p.first} has a point on every hole through ${h}. [wry] Boring golf. Beautiful golf.`,
          `[confident] ${p.first} has scored on every hole so far, through ${h}.`,
          `[impressed] ${p.first} has a point on every hole through ${h}. Not a single blank.`,
          `[confident] Through ${h}, ${p.first} hasn't wasted a hole. Points on all of them.`,
          `[impressed] Still no zeros for ${p.first}, through ${h}. [mock serious] Consistency, thy name is ${p.first}.`,
          `[impressed] ${p.first} has been bulletproof: no zeros through ${h}.`,
          `[impressed] Through ${h}, ${p.first} has scored on every single hole. [chuckles] The rest of the group would like to know the secret.`,
          `[playful] Not a single zero on ${p.first}'s card through ${h}. [whispers] Nobody say anything.`,
          `[matter-of-fact] No zeros yet for ${p.first}, through ${h}.`,
        ]),
      })
    } else {
      let run = 0
      while (run < h && (p.holes.get(h - run)?.points ?? 0) > 0) run++
      if (run >= 6 && run < h)
        notes.push({
          who: p.id,
          rank: 5,
          text: pick([
            `[confident] ${p.first} hasn't taken a zero since the ${ordinalOf(h - run)}. ${cap(words(run))} straight holes on the board.`,
            `[impressed] ${cap(words(run))} straight holes with a point for ${p.first}, all the way back to the ${ordinalOf(h - run + 1)}.`,
            `[confident] ${p.first} has found something. ${cap(words(run))} holes in a row on the board.`,
            `[impressed] ${p.first} has scored on ${words(run)} straight holes. [upbeat] Something has clicked.`,
            `[upbeat] ${cap(words(run))} holes in a row with points for ${p.first}. The zeros are a distant memory.`,
            `[confident] Since the ${ordinalOf(h - run)}, ${p.first} has scored on every hole. That's ${words(run)} straight.`,
            `[excited] ${p.first} has a point on ${words(run)} straight holes.`,
          ]),
        })
    }
    // Hot hand.
    if (h >= 3) {
      const last3 = pts(p, h - 2, h)
      if (last3 >= 9) notes.push({ who: p.id, rank: 8, text: pick([
            `[excited] ${p.first} is on fire: ${last3} points over the last three holes.`,
            `[impressed] ${p.first} has ${last3} points in the last three holes. [chuckles] Somebody pour some water on that.`,
            `[impressed] ${last3} points in three holes for ${p.first}. Heating up doesn't cover it.`,
            `[excited] ${p.first} is in the zone. ${last3} points over the last three.`,
            `[excited] Get the fire extinguisher. ${p.first} has ${last3} points in the last three holes.`,
            `[impressed] ${last3} points in three holes for ${p.first}. [mock serious] Nobody say anything. Nobody touch anything.`,
            `[energetic] ${p.first} has ${last3} points over the last three holes.`,
            `[confident] A strong run from ${p.first}: ${last3} points in the last three.`,
            `[impressed] ${p.first} has rattled off ${last3} points in three holes. [teasing] Hide the scorecard from the handicap committee.`,
            `[excited] ${last3} points in the last three for ${p.first}. That's a heater.`,
            `[upbeat] ${p.first} is rolling: ${last3} points over the last three.`,
            `[impressed] Three holes, ${last3} points for ${p.first}. [playful] Somebody bottle that.`,
            `[excited] ${p.first} has caught fire, ${last3} points in three holes.`,
            `[impressed] ${last3} points over three holes for ${p.first}. [playful] Don't talk to ${p.first}. Don't even make eye contact.`,
            `[upbeat] ${p.first} has ${last3} points across the last three holes.`,
            `[confident] A hot stretch for ${p.first}: ${last3} points in three holes.`,
          ]) })
    }
    // Net par machine.
    if (h >= 4 && [0, 1, 2, 3].every((k) => (p.holes.get(h - k)?.points ?? -1) === 2)) {
      notes.push({
        who: p.id,
        rank: 3,
        text: pick([
          `[excited] ${p.first} has made net par on four straight holes. [wry] Boring. Brutally effective.`,
          `[wry] Four straight net pars for ${p.first}. [chuckles] Like watching paint dry, and the paint is winning.`,
          `[energetic] ${p.first} is grinding: net par, net par, net par, net par.`,
          `[wry] Four net pars in a row for ${p.first}. Not flashy, but the accountant in all of us approves.`,
          `[upbeat] ${p.first} has gone net par on four straight. [chuckles] The fans are asleep. The scorecard is thrilled.`,
          `[confident] ${p.first} has strung together four straight net pars. Steady as a fence post.`,
          `[wry] Net par, four times running, for ${p.first}. Nobody is writing songs about it, but it adds up.`,
          `[excited] ${p.first} has gone four for four on net pars. [playful] Fairway, green, two putts, repeat.`,
          `[confident] Four in a row at net par for ${p.first}. The definition of not beating yourself.`,
          `[energetic] ${p.first} has made four straight net pars.`,
        ]),
      })
    }
    // True eagles today.
    for (let q = 1; q <= h; q++) {
      const kind = shotOf(p.holes.get(q))
      if (kind === 'ace') {
        // A hole in one never becomes a footnote: it stays in the call for the rest of the round.
        const fresh = q >= h - 2
        notes.push({
          who: p.id,
          rank: fresh ? 20 : 8,
          text: fresh
            ? pick([
                `[excited] We are still not over it. ${p.first} made a hole in one on the ${ordinalOf(q)}. [shouting] A hole in one!`,
                `[excited] In case anyone forgot, and nobody has: ${p.first}, hole in one, the ${ordinalOf(q)}.`,
                `[excited] The buzz has not died down. ${p.first} aced the ${ordinalOf(q)}, and the drinks tonight are on ${p.first}. That's the rule.`,
                `[awestruck] Nobody has stopped talking about it. ${p.first}. The ${ordinalOf(q)}. One swing. In the hole.`,
              ])
            : pick([
                `[playful] A reminder that ${p.first} made a hole in one on the ${ordinalOf(q)} today. [laughs] ${p.first} will be reminding everyone for the rest of time.`,
                `[playful] And yes, ${p.first} still has a hole in one on the card, from the ${ordinalOf(q)}.`,
                `[excited] Don't forget: ${p.first} made a hole in one on the ${ordinalOf(q)}. [laughs] Drinks are on ${p.first} tonight.`,
                `[upbeat] ${p.first}'s hole in one on the ${ordinalOf(q)} is still the only thing anybody wants to talk about.`,
              ]),
        })
        break
      }
      if (kind === 'eagle' || kind === 'albatross') {
        // Fresh, it's the headline; hours later, a footnote.
        const fresh = q >= h - 2
        notes.push({
          who: p.id,
          rank: fresh ? 9 : 2,
          text: fresh
            ? pick([
                `[excited] Let's talk about that true ${kind} from ${p.first} on the ${ordinalOf(q)}. [playful] Frame that scorecard.`,
                `[excited] We have to go back to the ${ordinalOf(q)}: a true ${kind} from ${p.first}. Not net. A true one.`,
                `[impressed] A true ${kind} for ${p.first} on the ${ordinalOf(q)}. [playful] Somebody get a photo of that card.`,
                `[excited] Stop everything. ${p.first} made a true ${kind} on the ${ordinalOf(q)}.`,
                `[excited] A true ${kind} for ${p.first} on the ${ordinalOf(q)}. [laughs] The drinks are on ${p.first}. That's the rule now.`,
                `[confident] The shot of the day so far: a true ${kind} from ${p.first} on the ${ordinalOf(q)}.`,
                `[excited] Hold the phone. A true ${kind} for ${p.first} on the ${ordinalOf(q)}.`,
                `[excited] ${p.first} just made a true ${kind} on the ${ordinalOf(q)}. [confident] No strokes. No asterisk.`,
                `[impressed] The ${ordinalOf(q)} belongs to ${p.first}: a true ${kind}. [chuckles] Somebody alert the local paper.`,
                `[excited] A true ${kind}, ${p.first}, the ${ordinalOf(q)}. [shouting] Say it again. A true ${kind}.`,
                `[excited] Big news from the ${ordinalOf(q)}: ${p.first} with a true ${kind}. [proud] That's going in the trip history.`,
                `[impressed] ${p.first} made a true ${kind} on the ${ordinalOf(q)}.`,
              ])
            : pick([
                `[playful] Never forget: ${p.first} made a true ${kind} on the ${ordinalOf(q)}.`,
                `[upbeat] And for the record, ${p.first} still has that true ${kind} from the ${ordinalOf(q)}.`,
                `[teasing] A reminder, in case ${p.first} hasn't mentioned it in the last five minutes: a true ${kind} on the ${ordinalOf(q)}.`,
                `[chuckles] Still talking about ${p.first}'s true ${kind} on the ${ordinalOf(q)}. We'll be talking about it all week.`,
                `[playful] In case anyone forgot, ${p.first} made a true ${kind} on the ${ordinalOf(q)}.`,
                `[warm] ${p.first}'s true ${kind} on the ${ordinalOf(q)} is still the shot everyone is talking about.`,
              ]),
        })
        break
      }
    }
    // Pick-ups.
    let ups = 0
    for (let q = 1; q <= h; q++) if (p.holes.get(q)?.pickedUp) ups++
    if (ups >= 2)
      notes.push({
        who: p.id,
        rank: 4,
        text: pick([
          `[dry] ${p.first} has picked up ${words(ups)} times today. [chuckles] Efficient, if nothing else.`,
          `[wry] ${cap(words(ups))} pick-ups for ${p.first}. The ball keeps ending up in ${p.first}'s pocket.`,
          `[matter-of-fact] ${p.first} has picked up ${words(ups)} times. [sarcastic] Pace of play has never been better.`,
          `[wry] ${cap(words(ups))} pick-ups for ${p.first}. [chuckles] The marshals would like to thank ${p.first} personally.`,
          `[dry] ${p.first} has picked up ${words(ups)} times today. [mock serious] Discretion is the better part of valor.`,
          `[matter-of-fact] ${p.first} has picked up on ${plural(ups, 'hole')} today.`,
          `[wry] ${p.first} has scooped up the ball ${words(ups)} times today. Keeping things moving.`,
          `[dry] ${cap(words(ups))} pick-ups for ${p.first}. [wry] Knowing when to fold them is a skill.`,
          `[chuckles] ${p.first} has pocketed the ball ${words(ups)} times. Pace of play thanks ${p.first}.`,
          `[wry] ${p.first}, ${words(ups)} pick-ups and counting. The group behind is grateful.`,
          `[dry] ${cap(words(ups))} times today, ${p.first} has picked up and moved on. [chuckles] Healthy, honestly.`,
          `[matter-of-fact] ${p.first} has ${words(ups)} pick-ups today.`,
        ]),
      })
  }
  // Closest to the pin.
  const ctp = new Map<string, number>()
  for (const r of c.db.ctp_results) if (r.round_id === c.detail.round.id && r.player_id && r.hole_number <= h) ctp.set(r.player_id, (ctp.get(r.player_id) ?? 0) + 1)
  for (const [id, k] of ctp) {
    const p = c.players.find((x) => x.id === id)
    // CTP is paid outside the app (Kyle 2026-10-11), so it's money, just not on the books.
    if (p && k >= 2) {
      notes.push({
        who: id,
        rank: 4,
        text: pick([
          `[confident] ${p.first} has ${words(k)} closest to the pins today. [chuckles] That's real money, settled up at the bar.`,
          `[upbeat] ${p.first} has won ${words(k)} closest to the pins. [wry] ${p.first} may not be winning the round, but ${p.first} is getting paid.`,
          `[impressed] ${cap(words(k))} closest to the pins for ${p.first}. The par 3s belong to ${p.first}.`,
          `[confident] ${p.first} owns the par 3s today: ${words(k)} closest to the pins. [playful] Cash, please.`,
          `[impressed] ${cap(words(k))} closest to the pins for ${p.first}. [chuckles] Forget the round, ${p.first} is running a side business.`,
          `[excited] ${p.first} has won ${words(k)} closest to the pins today.`,
          `[confident] ${p.first} has ${words(k)} closest to the pins today. [laughs] Somebody's buying the first round, and it's ${p.first}.`,
          `[impressed] ${cap(words(k))} closest to the pins for ${p.first}. [playful] ${p.first} is throwing darts out there.`,
          `[playful] ${p.first} is collecting closest to the pins like souvenirs. That's ${words(k)} today.`,
          `[confident] ${p.first} has stuck it close ${words(k)} times on the par 3s. That money gets settled later.`,
          `[energetic] ${cap(words(k))} closest to the pins for ${p.first}. That's paid in cash, later.`,
          `[upbeat] ${p.first} has ${words(k)} closest to the pins so far today.`,
        ]),
      })
    }
  }
  const out: string[] = []
  const used = new Set<string>()
  for (const note of notes.sort((a, b) => b.rank - a.rank)) {
    if (used.has(note.who)) continue
    used.add(note.who)
    out.push(note.text)
    if (out.length >= max) break
  }
  return out
}

/** Who's winning today, by how much, how much is left, and what it pays. */
function roundStakes(c: Ctx, pick: Pick): string[] {
  const b = board(c, c.complete)
  const left = c.n - c.complete
  const lines: string[] = []
  if (b.leaders.length > 1) {
    lines.push(
      b.leaders.length === c.players.length
        ? pick([
            `[excited] And get this: all ${words(c.players.length)} are dead level on ${b.top}. [incredulous] You cannot script this.`,
            `[excited] It's all square. Everybody on ${b.top}. [laughs] Total chaos.`,
            `[tense] All ${words(c.players.length)} tied on ${b.top}. [wry] Nobody wants it, or everybody does.`,
            `[excited] Dead heat. All ${words(c.players.length)} on ${b.top}. [chuckles] Good thing there's a tiebreaker this year.`,
            `[excited] All ${words(c.players.length)} level on ${b.top}. [wry] This is either great golf or equally bad golf. We'll let you decide.`,
            `[energetic] All ${words(c.players.length)} are level on ${b.top}.`,
            `[tense] Everybody is on ${b.top}. You could not draw it up any tighter.`,
            `[tense] All ${words(c.players.length)} level on ${b.top}. Nobody has blinked yet.`,
            `[excited] It's a ${words(c.players.length)}-way tie at ${b.top}. [laughs] Chaos reigns.`,
            `[dramatic] The whole field is on ${b.top}. Every hole from here is a playoff.`,
            `[upbeat] All square, everybody on ${b.top}. The tension is excellent. [wry] The golf, debatable.`,
            `[excited] Everybody's sitting on ${b.top}.`,
          ])
        : pick([
            `[tense] At the top, it's dead level: ${listOf(b.leaders.map((p) => p.first))} on ${b.top}, ${words(left)} to play.`,
            `[tense] ${listOf(b.leaders.map((p) => p.first))} are tied at ${b.top}. Nobody blinks.`,
            `[energetic] ${listOf(b.leaders.map((p) => p.first))}, level on ${b.top}. [chuckles] Relax, there's a tiebreaker this year. Kyle made sure of it.`,
            `[building excitement] It's a tie at the top, ${listOf(b.leaders.map((p) => p.first))} on ${b.top}, with ${words(left)} to play.`,
            `[upbeat] ${listOf(b.leaders.map((p) => p.first))} share the lead on ${b.top}, ${words(left)} to play.`,
            `[excited] We've got co-leaders. ${listOf(b.leaders.map((p) => p.first))}, ${b.top} apiece.`,
            `[tense] ${listOf(b.leaders.map((p) => p.first))} are locked together at ${b.top}. Somebody has to blink.`,
            `[energetic] There's nothing between ${listOf(b.leaders.map((p) => p.first))} at the top. ${b.top} each, ${words(left)} to play.`,
          ]),
    )
  } else {
    const L = b.leaders[0].first
    const S = b.chaser!.first
    if (b.gap <= 2) {
      lines.push(
        pick(
          left <= 4
            ? [
                `[tense] ${L} leads ${S} by ${b.gap} with ${words(left)} to play. [dramatic] This one's going to the wire.`,
                `[tense] ${L} is ${b.gap} up on ${S} with ${words(left)} left. [whispers] Nobody's breathing.`,
                `[tense] ${L} is up ${b.gap}, ${S} is chasing, and there ${left === 1 ? 'is' : 'are'} ${words(left)} to go. [chuckles] Somebody's going to need a drink after this, either way.`,
                `[tense] ${L} and ${S}, separated by ${b.gap}, with ${words(left)} to play. [whispers] Hold your breath.`,
                `[tense] ${L} is up ${b.gap}, but ${S} is breathing down ${L}'s neck with ${words(left)} left.`,
                `[serious] ${L} has ${an(b.gap)} ${b.gap}-point edge on ${S}, and ${words(left)} holes to hang on to it.`,
                `[serious] It's ${L} by ${b.gap} over ${S}, and ${words(left)} holes to settle it.`,
                `[tense] ${L} leads ${S} by ${b.gap}, ${words(left)} to go. [whispers] Nobody look at the scorecard.`,
              ]
            : [
                `[upbeat] ${L} leads ${S} by ${b.gap}, with ${words(left)} to play. [building excitement] Anything can happen.`,
                `[building excitement] It's ${L} by a nose, ${b.gap} clear of ${S} with ${words(left)} to go.`,
                `[tense] ${L} is in front, but ${S} is right there, ${b.gap} back with ${words(left)} to play.`,
                `[tense] Tight one. ${L} is up ${b.gap} on ${S} with ${words(left)} holes left.`,
                `[serious] ${L} leads ${S} by ${b.gap}. One bad bounce wipes that out, and there ${left === 1 ? 'is' : 'are'} ${words(left)} holes for it to happen.`,
                `[excited] ${L} leads by ${b.gap} over ${S}, ${words(left)} to play.`,
                `[energetic] ${L} is ${b.gap} up on ${S} with ${words(left)} to play. Plenty of golf left.`,
                `[upbeat] ${L} edges ${S} by ${b.gap}. ${cap(words(left))} holes is a long time.`,
                `[tense] Just ${b.gap} between ${L} and ${S}, ${words(left)} to play.`,
                `[tense] ${L} has the slimmest of leads, ${b.gap} over ${S}.`,
                `[measured] ${L} leads, ${S} trails by ${b.gap}, and there ${left === 1 ? 'is' : 'are'} ${words(left)} holes for that to change.`,
                `[excited] ${L} is ahead of ${S} by ${b.gap}.`,
              ],
        ),
      )
    } else if (b.gap <= 6) {
      lines.push(
        pick([
          `[energetic] ${L} leads by ${b.gap} over ${S}, ${words(left)} to play.${left > 1 ? ' [serious] Not safe. Not even close to safe.' : ''}`,
          `[upbeat] ${L} has ${an(b.gap)} ${b.gap} point cushion over ${S}, ${words(left)} to play. [wry] Cushions deflate.`,
          `[serious] ${L} is up ${b.gap}. ${S} needs a run, and has ${words(left)} holes to find one.`,
          `[wry] ${L} leads by ${b.gap}. ${S} is doing the math, and so is ${L}.`,
          `[excited] ${L} leads by ${b.gap}, ${S} is the nearest, and there ${left === 1 ? 'is' : 'are'} ${words(left)} to play.`,
          `[energetic] ${L} has ${an(b.gap)} ${b.gap} point lead on ${S}.${left > 6 ? ' A good start, not a finish.' : ''}`,
          `[upbeat] ${S} trails ${L} by ${b.gap} with ${words(left)} to play${left > 2 ? ', and needs a couple of good holes' : ''}.`,
          `[confident] ${L} is ${b.gap} up, and ${S} is the one giving chase.`,
          `[confident] ${L} holds ${an(b.gap)} ${b.gap}-point lead over ${S}, with ${words(left)} holes to protect it.`,
          `[serious] ${b.gap} points separate ${L} and ${S}. Close enough to feel it, far enough to worry.`,
          `[excited] ${L} leads ${S} by ${b.gap}, ${words(left)} to go.`,
        ]),
      )
    } else if (b.gap > 2 * left) {
      lines.push(
        pick([
          `[confident] ${L} leads by ${b.gap} with ${words(left)} to play. [chuckles] Somebody start engraving.`,
          `[confident] ${L} is ${b.gap} clear with ${words(left)} left. [wry] The rest are playing for pride, and there isn't much of that left either.`,
          `[confident] ${L} by ${b.gap} with ${words(left)} to go. [wry] This one is over, unless it isn't.`,
          `[energetic] ${b.gap} points clear with ${words(left)} left. [confident] ${L} could walk it in from here.`,
          `[confident] ${L} by ${b.gap}, ${words(left)} to play. [chuckles] The only thing that can stop ${L} now is a lightning delay.`,
          `[impressed] ${L} leads by ${b.gap} with ${words(left)} to play. It would take something special to catch ${L}.`,
          `[confident] ${L} is ${b.gap} clear with ${words(left)} left. Start the engraving. [chuckles] Lightly, in pencil.`,
          `[confident] ${b.gap} points up, ${words(left)} to play. ${L} can see the finish line from here.`,
          `[confident] ${L} has this one in hand, ${b.gap} clear with ${words(left)} to go.`,
          `[upbeat] ${L} leads by ${b.gap}. The math says it's all but over. [wry] The group says nothing is over.`,
          `[serious] ${L} by ${b.gap}, ${words(left)} to play. Only a disaster can stop this now.`,
          `[excited] ${L} leads by ${b.gap} with ${words(left)} to go.`,
        ]),
      )
    } else {
      lines.push(
        pick([
          `[impressed] ${L} is running away with it, ${b.gap} clear of ${S}.`,
          `[energetic] ${L} leads by ${b.gap}. ${S} is the closest thing to a challenger.`,
          `[confident] ${L} is ${b.gap} clear. Everybody else is fighting for second.`,
          `[confident] ${L} has opened up ${an(b.gap)} ${b.gap} point lead. [teasing] ${S}, the floor is yours.`,
          `[upbeat] ${L} leads by ${b.gap} over ${S}.`,
          `[impressed] ${L} has pulled clear, ${b.gap} ahead of ${S}.`,
          `[excited] ${L} leads by ${b.gap}. [sympathetic] ${S} is going to need some help.`,
          `[confident] ${L} is ${b.gap} up and pulling away. ${S} has some work to do.`,
          `[energetic] A ${b.gap} point lead for ${L}. [wry] ${S} is still in it, technically.`,
          `[confident] ${L} by ${b.gap}. [wry] The rest of the group is now playing for second, and for pride.`,
          `[upbeat] ${L} is ${b.gap} ahead of ${S}.`,
        ]),
      )
    }
    if (b.leaders.length === 1 && b.spread <= 4 && c.players.length > 2)
      lines.push(pick([`[building excitement] All ${words(c.players.length)} are within ${b.spread}. Anybody's round.`, `[tense] Only ${b.spread} points from first to last. Nobody is out of this.`, `[upbeat] First to last, ${b.spread} points. Wide open.`, `[building excitement] Just ${b.spread} points separate the whole field. One good hole and everything changes.`, `[confident] The whole field is within ${b.spread}. Nobody is out of it.`, `[upbeat] Top to bottom, the gap is just ${b.spread}. Anybody's day.`, `[tense] Last place is only ${b.spread} back. Nobody is safe, nobody is done.`, `[excited] Everyone is within ${b.spread} of the lead.`]))
  }
  const purse = pursesFor(c)
  if (purse.roundWinnerCents > 0 && left <= 9) {
    lines.push(
      b.leaders.length === 1
        ? pick([
            `[confident] There's ${dollars(purse.roundWinnerCents)} on this round, and ${b.leaders[0].first} has a hand on it.`,
            `[energetic] ${dollars(purse.roundWinnerCents)} to the winner today. [playful] ${b.leaders[0].first} can smell it.`,
            `[serious] ${b.leaders[0].first} is ${words(left)} holes from ${dollars(purse.roundWinnerCents)}.`,
            `[confident] The ${dollars(purse.roundWinnerCents)} round prize is ${b.leaders[0].first}'s to lose.`,
            `[chuckles] ${b.leaders[0].first} is already spending that ${dollars(purse.roundWinnerCents)}.`,
            `[upbeat] ${b.leaders[0].first} is in line for the ${dollars(purse.roundWinnerCents)} round prize.`,
            `[excited] ${dollars(purse.roundWinnerCents)} on the round, and ${b.leaders[0].first} is first in line.`,
            `[confident] ${b.leaders[0].first} has the inside track on today's ${dollars(purse.roundWinnerCents)}.`,
            `[building excitement] The round pays ${dollars(purse.roundWinnerCents)}, and ${b.leaders[0].first} is reaching for it.`,
            `[playful] ${b.leaders[0].first} can almost feel that ${dollars(purse.roundWinnerCents)} in the wallet.`,
            `[tense] Today's ${dollars(purse.roundWinnerCents)} belongs to ${b.leaders[0].first}, as long as the lead holds.`,
            `[energetic] ${b.leaders[0].first} is in front for the ${dollars(purse.roundWinnerCents)} round prize.`,
          ])
        : pick([
            `[building excitement] There's ${dollars(purse.roundWinnerCents)} on this round, and nobody owns it yet.`,
            `[upbeat] ${dollars(purse.roundWinnerCents)} on the round, and it's up for grabs.`,
            `[excited] ${dollars(purse.roundWinnerCents)} on the round, and it's sitting on the next tee box. [playful] Go get it.`,
            `[tense] ${dollars(purse.roundWinnerCents)} on the round, and it could go anywhere.`,
            `[upbeat] Nobody has a grip on today's ${dollars(purse.roundWinnerCents)} yet.`,
            `[upbeat] Today's ${dollars(purse.roundWinnerCents)} is still anyone's.`,
          ]),
    )
  }
  return lines
}

/** The week as it stands, live round included, and what it would pay right now. */
function weekStakes(c: Ctx, pick: Pick, finished: boolean): string[] {
  const st = buildStandings(c.db)
  if (!st.hasCountingRound || st.rows.length < 2) return []
  const [a, b] = st.rows
  const after = roundsAfter(c).length
  const lines: string[] = []
  const lead = a.position === b.position ? null : a
  const roundLeader = board(c, c.complete).leaders

  // Who led the week before today started.
  const before = st.rows
    .map((r) => ({ r, t: r.byRound.filter((e) => e.counts && e.roundNumber < c.roundNumber).reduce((s, e) => s + e.points, 0) }))
    .sort((x, y) => y.t - x.t)
  const hadRounds = c.roundNumber > 1 && before[0].t > 0
  const oldLeader = hadRounds && before[0].t > before[1].t ? before[0].r : null

  // Everyone level at the top, not just the first two listed.
  const levelNames = listOf(st.rows.filter((r) => r.total === a.total).map((r) => first(r.name)))
  if (!lead || a.total === b.total) {
    // Level on points: say who the tiebreaker favours.
    const how = lead ? st.tiebreakNote?.match(/leads on (.*)\.$/)?.[1] : null
    lines.push(
      how
        ? `[excited] On the week, ${levelNames} are level on ${a.total}, and ${first(a.name)} is ahead on ${how}.`
        : `[energetic] On the week, ${levelNames} are level on ${a.total}.`,
    )
    lines.push(
      pick([
        '[chuckles] This is why we have a tiebreaker now.',
        "[laughs] Somebody tell Kyle to check the math. [chuckles] Never mind, the app's got it.",
        "[wry] Don't worry, there's a tiebreaker. Kyle learned that one the hard way.",
        '[tense] Even on points. Every hole from here could decide it.',
        '[playful] All square on the week. Nobody gets to brag. Yet.',
        '',
      ]),
    )
  } else {
    const gap = a.total - b.total
    const holesLeft = c.n - c.complete
    const left =
      after > 0
        ? c.edge === 0 && !finished
          ? `, ${plural(after + 1, 'round')} to play` // on the first tee, today's still counts
          : `, ${plural(after, 'round')} still to come`
        : finished || holesLeft <= 0
          ? ''
          : holesLeft === 1
            ? ', with one hole left in the trip'
            : `, with ${plural(holesLeft, 'hole')} left in the trip`
    if (oldLeader && oldLeader.playerId !== a.playerId && !finished) {
      lines.push(`[excited] Big news on the week. ${first(a.name)} took the lead from ${first(oldLeader.name)} today, and now leads by ${gap}${left}.`)
    } else if (roundLeader.length === 1 && roundLeader[0].id !== a.playerId && !finished) {
      lines.push(`[upbeat] ${roundLeader[0].first} is winning the day, but ${first(a.name)} ${oldLeader?.playerId === a.playerId ? 'still leads' : 'leads'} the week, ${gap} clear of ${first(b.name)}${left}.`)
    } else {
      lines.push(
        finished && after === 0
          ? `[triumphant] And that's the week: ${first(a.name)} wins it by ${gap}.`
          : pick([
              `[excited] On the week, ${first(a.name)} leads ${first(b.name)} by ${gap}${left}.`,
              `[confident] For the whole trip, it's ${first(a.name)} on top, ${gap} ahead of ${first(b.name)}${left}.`,
              `[serious] In the championship, ${first(a.name)} leads ${first(b.name)} by ${gap}${left}.`,
              `[confident] The week belongs to ${first(a.name)} for now, ${gap} up on ${first(b.name)}${left}.`,
              `[energetic] Overall, ${first(a.name)} is ${gap} clear of ${first(b.name)}${left}.`,
              `[upbeat] On the week, ${first(a.name)} is ${gap} up on ${first(b.name)}${left}. [chuckles] Don't order the trophy engraving yet.`,
              `[excited] ${first(a.name)} leads the week by ${gap} over ${first(b.name)}${left}.`,
              `[energetic] ${first(a.name)} is ${gap} ahead of ${first(b.name)} on the week${left}.`,
              `[confident] The trip lead belongs to ${first(a.name)}, ${gap} up on ${first(b.name)}${left}.`,
              `[building excitement] In the big race, ${first(a.name)} leads ${first(b.name)} by ${gap}${left}.`,
              `[confident] ${first(a.name)} sits on top of the week, ${gap} clear of ${first(b.name)}${left}.`,
              `[upbeat] Across the whole trip, ${first(a.name)} is ${gap} better than ${first(b.name)}${left}.`,
              `[excited] ${first(a.name)} has the week by ${gap} over ${first(b.name)}${left}. [teasing] ${first(b.name)} has heard about it.`,
              `[serious] For the championship, it's ${first(a.name)} by ${gap} over ${first(b.name)}${left}.`,
            ]),
      )
    }
  }
  const purse = pursesFor(c)
  const third = st.rows[2]
  if (lead && purse.champFirstCents > 0 && (after === 0 || finished) && (!third || third.position !== b.position)) {
    lines.push(
      finished && after === 0
        ? `[confident] That's ${dollars(purse.champFirstCents)} for ${first(a.name)} and ${dollars(purse.champSecondCents)} for ${first(b.name)}.`
        : `[energetic] If it ended right now, ${first(a.name)} takes home ${dollars(purse.champFirstCents)} and ${first(b.name)} ${dollars(purse.champSecondCents)}.`,
    )
  }
  return lines
}

/**
 * The week after a round that wasn't the first: what today did to it. Who led coming in, who
 * leads going out, how the cushion moved, and the day's biggest mover. Null on the first round
 * or a points tie at the top, where `weekStakes` already says what there is to say.
 */
function weekWrap(c: Ctx, pick: Pick): string[] | null {
  const st = buildStandings(c.db)
  if (!st.hasCountingRound || st.rows.length < 2) return null
  const [a, b] = st.rows
  if (a.position === b.position || a.total === b.total) return null
  const beforeOf = (r: (typeof st.rows)[number]) => r.byRound.filter((e) => e.counts && e.roundNumber < c.roundNumber).reduce((sum, e) => sum + e.points, 0)
  const before = st.rows.map((r) => ({ r, t: beforeOf(r) })).sort((x, y) => y.t - x.t)
  if (before[0].t === 0) return null
  const A = first(a.name)
  const B = first(b.name)
  const gap = a.total - b.total
  const after = roundsAfter(c).length
  const left = `[upbeat] ${cap(plural(after, 'round'))} to play.`
  const oldSole = before[0].t > before[1].t ? before[0].r : null
  const g0 = before[0].t - before[1].t
  const { ids } = resolveRoundWinnerIds(c.detail)
  const dayWinner = ids.length === 1 && ids[0] !== a.playerId ? first(c.db.players.find((p) => p.id === ids[0])?.name ?? '') : null
  const lines: string[] = []
  if (oldSole && oldSole.playerId !== a.playerId) {
    const was = before[0].t - beforeOf(a)
    const Old = first(oldSole.name)
    lines.push(
      pick([
        `[excited] And the week has a new leader. ${A} started the day ${was} behind ${Old} and ends it ${gap} in front${B === Old ? '' : ` of ${B}`}.`,
        `[excited] Big movement on the week. ${Old} came in leading. Now it's ${A} out front, ${gap} clear${B === Old ? '' : ` of ${B}`}.`,
        `[building excitement] Moving day. ${A} was ${was} back this morning and is ${gap} up tonight. ${Old} has been passed.`, `[dramatic] ${Old} had the lead this morning and does not have it now. ${A} is in front on the week by ${gap}.`, `[excited] The week has flipped. ${A}, ${was} behind at breakfast, now leads by ${gap}.`,
        `[excited] Change at the top of the week: ${A} wipes out ${an(was)} ${was}-point deficit to ${Old} and leads${B === Old ? '' : ` ${B}`} by ${gap}.`,
      ]),
    )
  } else if (!oldSole && before.find((x) => x.r.playerId === a.playerId)!.t < before[0].t) {
    // The lead was shared this morning, and not by the player who has it now.
    const tied = listOf(before.filter((x) => x.t === before[0].t).map((x) => first(x.r.name)))
    lines.push(pick([`[excited] ${tied} came in sharing the week. [impressed] ${A} went past them, and leads ${B} by ${gap}.`, `[building excitement] ${tied} were level at the top this morning. Now it's ${A}, by ${gap} over ${B}.`]))
  } else if (!oldSole) {
    lines.push(pick([`[building excitement] The week was level coming in. It isn't now: ${A} leads ${B} by ${gap}.`, `[confident] ${A} breaks the tie on the week and leads ${B} by ${gap}.`, `[excited] Somebody had to blink. ${A} is ${gap} clear of ${B} on the week.`, `[excited] All square on the week this morning. Now it's ${A} by ${gap} over ${B}.`, `[confident] The deadlock on the week is over, and ${A} is ${gap} to the good.`]))
  } else if (dayWinner) {
    lines.push(
      gap < g0
        ? pick([`[energetic] ${dayWinner} won the day, but ${A} still owns the week: ${gap} clear of ${B}, down from ${g0}.`, `[upbeat] The day went to ${dayWinner}. The week is still ${A}'s, but the lead is down from ${g0} to ${gap}.`, `[confident] ${dayWinner} takes the round, and ${A} keeps the week, ${gap} up on ${B}. It was ${g0} this morning.`, `[excited] Today was ${dayWinner}'s. The week's still ${A}'s, but the lead slipped from ${g0} to ${gap}.`])
        : pick([`[energetic] ${dayWinner} won the day, but ${A} still owns the week, ${gap} clear of ${B}.`, `[upbeat] The day went to ${dayWinner}. The week is still ${A}'s, by ${gap} over ${B}.`, `[confident] ${dayWinner} takes the round, and ${A} keeps the week, ${gap} up on ${B}.`, `[excited] Today was ${dayWinner}'s. The week is still ${A}'s, ${gap} clear of ${B}.`, `[upbeat] A good day for ${dayWinner}, and no damage done to ${A}, who leads the week by ${gap}.`]),
    )
  } else if (gap > g0) {
    lines.push(
      pick([
        `[confident] On the week, ${A} came in leading by ${g0} and leaves leading by ${gap}. [serious] ${B} has work to do.`,
        `[impressed] ${A} is pulling away on the week. The lead was ${g0} this morning, and it's ${gap} over ${B} now.`,
        `[impressed] The week is getting away from everybody but ${A}. ${g0} up this morning, ${gap} up now, and ${B} is the nearest.`,
        `[confident] ${A} padded the lead on the week, ${g0} to ${gap}. ${B} is the closest, and not very close.`, `[wry] The rich get richer. ${A}'s lead on the week grows from ${g0} to ${gap}.`, `[confident] ${A} came for the day and took more of the week too: ${gap} up now, from ${g0}.`, `[serious] If anyone is going to catch ${A}, it needs to start soon. The lead is ${gap}, up from ${g0}.`,
      ]),
    )
  } else if (gap < g0) {
    lines.push(
      pick([
        `[energetic] ${A} still leads the week, but the cushion went from ${g0} to ${gap}. [building excitement] ${B} is coming.`,
        `[upbeat] On the week, ${A}'s lead shrank today, from ${g0} to ${gap}. ${B} can see it from here.`,
        `[building excitement] The week just got interesting. ${A} led by ${g0} this morning and leads ${B} by ${gap} tonight.`,
        `[excited] ${A} is still on top of the week, but only by ${gap} now. It was ${g0}.`, `[energetic] The lead got smaller today. ${A} is up ${gap} on the week, down from ${g0}.`, `[excited] We have a race. ${A} by ${gap} over ${B}, and it was ${g0} when the day began.`, `[tense] ${A} leads the week by ${gap}. This morning it was ${g0}, and ${B} knows it.`,
      ]),
    )
  } else {
    lines.push(pick([`[upbeat] Nothing changed on the week. ${A} still leads ${B} by ${gap}.`, `[excited] On the week, ${A} leads ${B} by ${gap}, same as this morning.`, `[confident] ${A} keeps the week at arm's length: ${gap} clear of ${B}, exactly where it started.`, `[wry] A lot of golf, and no change on the week: ${A} by ${gap}.`]))
  }
  // The day's biggest mover toward the top, when it isn't the story already told.
  const nowLead = a.total
  const movers = st.rows
    .filter((r) => r.playerId !== a.playerId && r.playerId !== b.playerId && r.playerId !== oldSole?.playerId)
    .map((r) => ({ r, was: before[0].t - beforeOf(r), now: nowLead - r.total }))
    .filter((m) => m.was - m.now >= 4)
    .sort((x, y) => y.was - y.now - (x.was - x.now))
  if (movers[0]) {
    const m = movers[0]
    lines.push(pick([`[upbeat] Mover of the day: ${first(m.r.name)}, from ${m.was} back to ${m.now} back.`, `[wry] Quietly, ${first(m.r.name)} made up ground: ${m.was} behind this morning, ${m.now} behind tonight.`, `[playful] Don't sleep on ${first(m.r.name)}, who cut the deficit from ${m.was} to ${m.now} today.`, `[energetic] ${first(m.r.name)} is creeping up: ${m.was} back this morning, ${m.now} back now.`, `[building excitement] Keep an eye on ${first(m.r.name)}. The gap to the top went from ${m.was} to ${m.now} today.`, `[impressed] Biggest climber: ${first(m.r.name)}, who made up ${m.was - m.now} on the lead.`]))
  }
  lines.push(left)
  const purse = pursesFor(c)
  const third = st.rows[2]
  if (purse.champFirstCents > 0 && (!third || third.position !== b.position))
    lines.push(`[upbeat] If it ended right now, ${A} takes home ${dollars(purse.champFirstCents)} and ${B} ${dollars(purse.champSecondCents)}.`)
  return lines
}

/** The next hole: length, par, how hard, who gets a shot, and what's up for grabs. */
function upNext(c: Ctx, hole: number, pick: Pick, intro = true, brief = false): string[] {
  const info = c.holes.find((h) => h.holeNumber === hole)
  if (!info || hole > c.n) return []
  const y = teeYardage(c, hole)
  const what = `${y ? `${y}-yard ` : ''}par ${info.par}`
  const lastHole = hole === c.n
  const lastOfTrip = lastHole && roundsAfter(c).length === 0
  let flavor = ''
  if (lastOfTrip) flavor = ', the last hole of the trip'
  else if (lastHole) flavor = ', the last hole of the round'
  else if (info.strokeIndex === 1) flavor = ', the hardest hole on the course'
  else if (info.strokeIndex <= 3) flavor = ', one of the hardest holes on the course'
  else if (info.strokeIndex >= 17) flavor = ', one of the easiest on the card'
  const lines = [`${intro ? `${pick(['[excited] Up next', '[energetic] Next up', '[energetic] Coming up', '[upbeat] On deck', '[upbeat] Next on the card', '[upbeat] Waiting for them', '[energetic] Next', '[energetic] Up ahead', '[excited] Next stop', '[serious] The next test', '[upbeat] Coming up next', '[energetic] Straight ahead'])},` : '[excited] The group is on'} the ${ordinalOf(hole)}: a ${what}${flavor}.`]

  const getting = c.players.filter((p) => (p.holes.get(hole)?.strokesReceived ?? 0) >= 1)
  const two = getting.filter((p) => (p.holes.get(hole)?.strokesReceived ?? 0) >= 2)
  // A routine update only mentions the strokes when they split the group, and a par 3's pin.
  if (brief) {
    // Someone's last shot of the round, on the back nine.
    const lastShot = hole >= 10 && hole < c.n ? getting.filter((p) => ![...p.holes.values()].some((x) => x.holeNumber > hole && x.holeNumber <= c.n && (x.strokesReceived ?? 0) > 0)) : []
    const lastNote = lastShot.length === 1 && getting.length > 1 ? ` [energetic] It's ${lastShot[0].first}'s last shot of the round.` : lastShot.length === 1 ? ` [upbeat] It's the last one ${lastShot[0].first} gets this round.` : ''
    if (getting.length > 0 && getting.length < c.players.length)
      lines.push(`[energetic] ${listOf(getting.map((p) => p.first))} ${getting.length === 1 ? 'gets' : 'get'} a shot there${two.length ? `, and ${listOf(two.map((p) => p.first))} ${two.length === 1 ? 'gets' : 'get'} two` : ''}.${lastNote}`)
    else if (getting.length > 0 && two.length > 0 && two.length < getting.length)
      lines.push(`[energetic] Everybody gets a shot there, and ${listOf(two.map((p) => p.first))} ${two.length === 1 ? 'gets' : 'get'} two.`)
    if (info.par === 3) lines.push(pick(['[upbeat] Closest to the pin is up for grabs.', "[excited] And there's a closest to the pin on it.", '[playful] And a closest to the pin to play for.']))
    // "Next, a par 4" on its own is filler; the hole is worth naming when something rides on it.
    return lines.length > 1 || flavor || !intro ? lines : []
  }
  if (getting.length === 0) lines.push(pick(['[energetic] Nobody gets a shot there. Straight up.', '[confident] No strokes on this one. Everybody plays it straight.', '[upbeat] Nobody gets any help here.', '[serious] No shots given. Earn it.', '[excited] Nobody gets a stroke on this one.', '[confident] Nobody gets a stroke there. Pure golf.', '[serious] No shots on this one. Every point gets earned.', '[energetic] Strokes are off the table here.', '[wry] No strokes. The handicap stays in the bag.', '[upbeat] Nobody gets help on this one. Play it as it lies.', '[excited] No strokes on this hole.']))
  else if (getting.length === c.players.length) lines.push(pick(['[energetic] Everybody gets a shot there.', '[upbeat] Strokes for everyone on this one.', '[upbeat] Shots for the whole group here.', '[wry] Everybody gets a stroke. How generous.', '[playful] A stroke for everyone. Nobody can complain.', '[excited] Everybody gets one there.']))
  else lines.push(`[energetic] ${listOf(getting.map((p) => p.first))} ${getting.length === 1 ? 'gets' : 'get'} a shot there${two.length ? `, and ${listOf(two.map((p) => p.first))} ${two.length === 1 ? 'gets' : 'get'} two` : ''}.`)

  if (info.par === 3) lines.push(pick([
        "[upbeat] It's a par 3, so there's a closest to the pin up for grabs.",
        '[playful] Par 3. Somebody is about to get paid for being close.',
        '[energetic] A par 3, and a closest to the pin, settled in cash.',
        '[confident] Par 3. Hit the green, collect your money.',
        '[wry] Par 3. Aim for the flag, settle for the green, blame the wind.',
        '[upbeat] Par 3, and a closest to the pin up for grabs.',
        '[playful] A par 3. Get it close, get paid later.',
        '[building excitement] Par 3. One swing to be a hero.',
        '[upbeat] A par 3, and closest to the pin money on the side.',
        '[confident] Par 3. Somebody is going to stick one.',
      ]))
  else if (info.par === 5 && !lastHole) lines.push(pick([
        '[wry] A par 5. Birdie chance, or disaster chance.',
        '[serious] A par 5, where rounds get made and rounds get ruined.',
        '[excited] Par 5. Big hitters, this is your moment.',
        '[upbeat] A par 5, and three good swings away from a birdie. [chuckles] Or six bad ones.',
        "[wry] Par 5. Long enough for everyone to hit at least one great shot, and at least one they'll deny.",
        '[excited] Par 5. Plenty of room for a birdie, and plenty for trouble.',
        '[playful] A par 5. Reachable for some, a three-act play for others.',
        '[energetic] A par 5, where patience pays.',
        "[chuckles] Par 5. Three shots if you're good, five if you're honest.",
      ]))
  return lines
}

/** Two or three holes left: name the finish. */
function theFinish(c: Ctx, from: number, intro = 'Then'): string | null {
  const rest = c.holes.filter((h) => h.holeNumber > from && h.holeNumber <= c.n)
  if (rest.length === 0 || rest.length > 3) return null
  return `[upbeat] ${intro} ${listOf(rest.map((h) => `the ${ordinalOf(h.holeNumber)}, a par ${h.par}`))}, to finish.`
}

function closeLine(phase: CallPhase, pick: Pick, lastRound: boolean): string {
  const pools: Record<string, string[]> = {
    early: ['[warm] Plenty of golf left.', "[chuckles] It's early. Nobody panic. Yet.", '[excited] Lots of golf to play.', '[playful] Settle in. This is going to be a long one.', '[warm] Deep breaths, everybody.', '[upbeat] More soon.', '[energetic] Lots of holes left.', '[wry] Long way to go. Pace yourselves.', '[teasing] Early days. Nobody start the victory speech.', '[wry] Plenty of time to recover. Or not.', '[warm] Stay loose, gentlemen.', '[upbeat] More to come.', '[warm] Check back soon.'],
    front: ['[playful] Keep it in the short grass, boys.', '[wry] Keep your heads down and your scorecards honest.', "[upbeat] We'll check back in a few holes.", '[warm] Fairways and greens.', "[upbeat] Stay tuned. We'll be right here.", "[warm] That's the update. Swing easy.", '[upbeat] More in a few holes.', '[playful] Hit it straight, find it fast.', '[upbeat] Stay tuned, more in a bit.', "[warm] We'll catch up again at the turn.", '[upbeat] Keep the ball in play.', '[warm] Swing smooth. More soon.', "[excited] That's the latest.", '[playful] Fairways, gentlemen. Fairways.', '[warm] Stay with us.'],
    turn: ['[upbeat] Grab a drink at the turn. The back nine waits for no one.', '[serious] Nine to go. Make them count.', '[chuckles] Refuel, regroup, and try to remember how to putt.', '[building excitement] Back nine next. Somebody is about to get hot.', '[upbeat] On to the back nine.', '[upbeat] Back nine coming up.', '[warm] Nine more. Stretch the legs and go.', '[upbeat] Halfway done. The good part is next.', '[playful] Refill the water, then the back nine.', '[teasing] Back nine next. Somebody make it interesting.', '[grand] Onward.'],
    back: ["[wry] We'll be right here when it gets ugly.", '[tense] Stay tuned. This thing is far from over.', '[dramatic] Hold on to something.', "[wry] We'll check in again before it gets out of hand.", '[building excitement] Plenty of drama left.', '[tense] Stay with us. This one has a twist or two left.', '[upbeat] More as it happens.', '[energetic] Still plenty to play.', "[building excitement] Don't go anywhere.", "[tense] Things could change fast. We'll be here.", '[dramatic] More drama to come.', '[wry] The back nine has a way of surprising people. Stay tuned.', "[warm] We'll check back soon.", '[warm] Stay with us.'],
    closing: lastRound
      ? ['[tense] Everything on the line. Strap in.', '[chuckles] Somebody is about to be very rich, relatively speaking. Strap in.', '[serious] This is it. The whole trip, right here.', '[tense] Breathe, gentlemen. This is what we came for.', '[dramatic] The trophy is in the building.', '[tense] The whole trip comes down to this. Strap in.', '[serious] Last holes of the trip. Make them count.', '[tense] Everything is on the line now.', '[serious] This is what the whole week was for.', '[tense] The final holes of the trip. Breathe.']
      : ['[tense] Strap in.', "[upbeat] Bring it home, boys. We'll see you at the 18th.", '[serious] Finish strong.', "[teasing] Nobody choke. We'll see you on the last green.", '[serious] Home stretch. Make it count.', '[upbeat] Bring it home.', '[upbeat] Just a few more swings. Make them count.', "[serious] Close it out, gentlemen. We'll see you at the last hole.", '[confident] Finish the job.', '[tense] Last few holes. No regrets.', '[excited] Stay calm, swing easy, bring it home.', "[warm] We'll see you at the end."],
  }
  return pick(pools[phase] ?? pools.front)
}

// ── The three calls ──────────────────────────────────────────────────────────

/**
 * How much airtime a finished hole deserves, for picking the headline of a live call. Follows
 * holeAction's branch order, so the rank matches the line it will say: an ace, a true eagle, a
 * lead changing hands, the leader coming back to the field, a blow-up, a hole won outright.
 */
function holeRank(c: Ctx, h: number): number {
  const rows = c.players.map((p) => ({ p, pts: p.holes.get(h)?.points ?? 0, kind: shotOf(p.holes.get(h)) }))
  if (rows.some((r) => r.kind === 'ace')) return 100
  if (rows.some((r) => r.kind === 'eagle' || r.kind === 'albatross')) return 90
  const now = board(c, h)
  const prev = h > 1 ? board(c, h - 1) : null
  const soleNow = now.leaders.length === 1 ? now.leaders[0] : null
  const soleBefore = prev && prev.leaders.length === 1 ? prev.leaders[0] : null
  const sorted = [...rows].sort((a, b) => b.pts - a.pts)
  const best = sorted[0].pts
  const was = prev ? prev.gap : 0
  let rank = 0
  if (best === 0) rank = 20
  else if (h === 1) rank = 15
  else if (soleNow && prev && soleNow.id !== soleBefore?.id) rank = soleBefore ? 60 : 55
  else if (!soleNow && soleBefore) rank = 55
  else if (soleNow && (soleNow.holes.get(h)?.points ?? 0) === 0 && now.gap < was) rank = 45
  else if (sorted.length > 1 && sorted[1].pts < best && best >= 3) rank = 30
  else if (soleNow && Math.abs(now.gap - was) >= 2) rank = 25
  else if (rows.some((r) => r.pts === 0)) rank = 15
  if (blowUps(c, h).length > 0) rank = Math.max(rank, 40)
  const par = c.holes.find((x) => x.holeNumber === h)?.par
  if (par === 3 && c.db.ctp_results.some((r) => r.round_id === c.detail.round.id && r.hole_number === h && r.player_id)) rank = Math.max(rank, 15)
  return rank
}

/** Does a line already tell the listener who leads? */
const saysLead = (line: string) => /\b(lead|leads|leader|level|tied|tie|share|all square|in front|clear|ahead)\b/i.test(line)

/**
 * A live update (Kyle 2026-12-03, "the walk to the next tee"): one headline, what it did to the
 * round, and why the next hole matters. Covers the holes since the last call the listener heard
 * (`since`), up to four, and calls at most two of them. A quiet stretch gets one line. No generic
 * welcome and no sign-off; the location rides on a short tag. The turn keeps its fuller shape.
 */
function liveCall(c: Ctx, phase: CallPhase, pick: Pick): string[] {
  const since = c.mem.since
  const lastRound = roundsAfter(c).length === 0
  const h = c.complete
  const next = h + 1
  const left = c.n - h
  if (phase === 'turn') {
    const out = [openLine(c, phase, pick), ...stretchReview(c, phase, pick), ...halftime(c, pick)]
    out.push(...weekLine(c, pick, phase))
    out.push(...upNext(c, next, pick, c.edge <= h, true))
    out.push(closeLine(phase, pick, lastRound))
    return out
  }

  const from = since === undefined ? Math.max(1, h - 1) : since >= h ? h : Math.max(since + 1, h - 3, 1)
  const span: { hole: number; rank: number }[] = []
  for (let x = from; x <= h; x++) span.push({ hole: x, rank: holeRank(c, x) })
  const byRank = span.filter((x) => x.rank >= 15).sort((a, b) => b.rank - a.rank || b.hole - a.hole)
  const chosen = byRank.filter((x, i) => i === 0 || (i === 1 && x.rank >= 40)).sort((a, b) => a.hole - b.hole)
  const top = byRank[0]?.rank ?? 0
  const course = c.course
  const tag = pick(h === 1 ? [`[energetic] One hole in on ${course}.`, `[upbeat] ${cap(course)}, after one.`] : [`[excited] Through ${h} on ${course}.`, `[energetic] ${cap(course)}, through ${h}.`, `[upbeat] ${cap(words(h))} down on ${course}.`, `[excited] ${cap(course)}, ${plural(h, 'hole')} in.`])

  const out: string[] = []
  const news: string[] = chosen.map((x) => holeCall(c, x.hole, pick)).filter(Boolean)
  if (news.length === 0) {
    const b = board(c, h)
    // "Nothing changes" has to be true of the whole stretch: same leaders, same gap as before it.
    const was = board(c, from - 1)
    const ids = (x: typeof b) => x.leaders.map((p) => p.id).sort().join()
    const sameLeaders = from > 1 && ids(was) === ids(b)
    const same = sameLeaders && was.gap === b.gap
    const names = listOf(b.leaders.map((p) => p.first))
    const lead = same
      ? b.leaders.length === 1
        ? `${names} still leads by ${b.gap}`
        : `${names} still share the lead`
      : b.leaders.length > 1
        ? `${names} share the lead now`
        : sameLeaders
          ? `${names} leads by ${b.gap}, ${b.gap > was.gap ? 'up' : 'down'} from ${was.gap}`
          : `${names} leads by ${b.gap} now`
    const where = span.length === 1 ? `the ${ordinalOf(h)}` : span.length === 2 ? `the ${ordinalOf(h - 1)} and ${ordinalOf(h)}` : `the last ${words(span.length)} holes`
    // In the last few holes the stakes line below says who leads, with feeling.
    if (!same)
      news.push(
        pick([
          `[energetic] Quiet on ${where}. ${lead}.`,
          `[upbeat] Steady golf on ${where}. ${lead}.`,
          `[excited] Nothing loud on ${where}. ${lead}.`,
          `[energetic] A small move on ${where}: ${lead}.`,
        ]),
      )
    else if (left <= 3) news.push(pick([`[upbeat] Nothing changes on ${where}.`, `[excited] No movement on ${where}.`, `[energetic] ${cap(where)} came and went.`]))
    else news.push(
      pick([
        `[upbeat] Nothing changes on ${where}. ${lead}.`,
        `[excited] Quiet on ${where}. ${lead}.`,
        `[energetic] ${cap(where)} came and went. ${lead}.`,
        `[upbeat] No movement on ${where}. ${lead}.`,
        `[excited] ${cap(where)} changed nothing at the top. ${lead}.`,
        `[energetic] Steady golf on ${where}. ${lead}.`,
      ]),
    )
  }
  // The last lead the news stated may be from a few holes back. If it has moved since, say where
  // it is now, or the listener walks away with the old number.
  const lastLead = chosen.map((x, i) => ({ hole: x.hole, text: news[i] ?? '' })).filter((x) => saysLead(x.text)).pop()
  if (lastLead && lastLead.hole < h) {
    const then = board(c, lastLead.hole)
    const now = board(c, h)
    const key = (x: typeof now) => `${x.gap}|${x.leaders.map((p) => p.id).sort().join()}`
    if (key(then) !== key(now)) {
      const names = listOf(now.leaders.map((p) => p.first))
      news.push(
        now.leaders.length > 1
          ? pick([`[upbeat] Since then it has tightened up: ${names} share the lead.`, `[excited] And now, through ${h}, ${names} share the lead.`])
          : pick([`[energetic] And now, through ${h}, ${names} leads by ${now.gap}.`, `[upbeat] That was then. It's ${names} by ${now.gap} through ${h}.`]),
      )
    }
  }
  // The best line first when it's big; otherwise a quick where-are-we, then the news.
  if (top >= 55) out.push(...news, tag)
  else out.push(tag, ...news)
  const partial = c.story?.entries.find((e) => e.kind === 'partial')
  if (partial) out.push(storyLine(partial))
  // What the stretch did between the two at the top, when the news didn't already put a number on it.
  const swing = swingLine(c, from, pick)
  const showSwing = !!swing && (span.length > 1 || !news.some((l) => l.includes(swing.loser)))
  // A lead we called earlier, gone now.
  const lost = lostLeadCallback(c, pick)
  // Kyle in the booth, now and then: he may take the swing as his own analysis.
  const host = hostLive(c, pick, chosen.map((x) => x.hole), showSwing ? swing!.text : null, !!lost, lastRound, left)
  if (showSwing && !host.tookSwing) out.push(swing!.text)
  out.push(lost ?? '')
  out.push(...host.lines)

  // On the last day the week is the championship, so it comes before the day's own race; in the
  // last three holes it says exactly what it takes.
  if (lastRound) out.push(...(left <= 3 ? championshipLine(c, pick, next) : weekLine(c, pick, phase)))
  // Who leads today, if the news didn't say. In the last few holes, the stakes say it with feeling.
  const said = news.some(saysLead)
  if (!said || (left <= 3 && chosen.length === 0)) out.push(roundStakes(c, pick)[0])
  // Not the last day: in the last three holes, what the chaser needs to take the round.
  if (!lastRound && left <= 3) out.push(roundNeedsLine(c, pick) ?? '')
  // The last nine, once a round: on the call that covers the 14th.
  if (from <= 14 && h >= 14 && top < 55) out.push(...stretchReview(c, 'back', pick).slice(0, 1))
  // Something brewing, on an otherwise quiet stretch. A hole in one is never old news.
  const eagleSaid = out.some((l) => /true (eagle|albatross)|hole in one/i.test(l))
  const notes = colorNotes(c, pick, 1).filter((l) => !(eagleSaid && /true (eagle|albatross)|hole in one/i.test(l)))
  out.push(
    ...notes
      .filter((l) => (top < 30 && phase !== 'early' && phase !== 'closing') || /hole in one/i.test(l))
      // A true eagle the listener already heard called is not news twice.
      .filter((l) => since === undefined || !/true (eagle|albatross)/i.test(l)),
  )
  if (!lastRound) out.push(...weekLine(c, pick, phase))
  // Two to play: what the round pays.
  if (left === 2) out.push(...roundStakes(c, pick).slice(1).filter((l) => /\$/.test(l)))
  const nextUp = upNext(c, next, pick, c.edge <= h, true)
  out.push(...nextUp)
  if (phase === 'closing') {
    // "Then the 18th" only makes sense after the 17th has been named.
    out.push((nextUp.length > 0 ? theFinish(c, next) : theFinish(c, h, 'Still to come:')) ?? '')
    if (lastRound) out.push(closeLine(phase, pick, lastRound))
  }
  return out
}

/**
 * The swing between today's top two over the holes a call covers. Head to head, the same two
 * players at both ends, so a change in who is second never reads as a swing. Three points or more.
 */
function swingLine(c: Ctx, from: number, pick: Pick): { text: string; loser: string } | null {
  const start = from - 1
  if (start < 1) return null
  const now = board(c, c.complete)
  const [a, b] = now.rows
  if (!a || !b) return null
  const swing = a.s - b.s - (pts(a.p, 1, start) - pts(b.p, 1, start))
  if (Math.abs(swing) < 3) return null
  const gainer = swing > 0 ? a.p : b.p
  const loser = swing > 0 ? b.p : a.p
  const k = words(Math.abs(swing))
  const when = from === c.complete ? `on the ${ordinalOf(from)}` : `since the ${ordinalOf(start)}`
  return {
    loser: loser.first,
    text: pick([
      `[excited] That's a ${k}-point swing between ${gainer.first} and ${loser.first} ${when}.`,
      `[confident] ${gainer.first} has taken ${k} points off ${loser.first} ${when}.`,
      `[energetic] Head to head, ${gainer.first} has gained ${k} on ${loser.first} ${when}.`,
    ]),
  }
}

/**
 * The listener heard us call a lead of four or more earlier this round, and it's gone. Once per
 * round per leader, and only off a lead the scores still confirm (see compose).
 */
function lostLeadCallback(c: Ctx, pick: Pick): string | null {
  const big = [...c.mem.heard].filter((x) => x.gap >= 4 && x.through < c.complete).sort((a, b) => b.gap - a.gap || a.through - b.through)[0]
  if (!big) return null
  const now = board(c, c.complete)
  if (now.leaders.length === 1 && now.leaders[0].id === big.leaderId) return null
  const key = `lost-lead:${c.roundNumber}:${big.leaderId}`
  if (c.mem.spent.has(key) || c.mem.fired.includes(key)) return null
  const L = c.players.find((p) => p.id === big.leaderId)
  if (!L) return null
  c.mem.fired.push(key)
  const k = words(big.gap)
  const on = ordinalOf(big.through)
  return pick([
    `[wry] We had ${L.first} ${k} clear after the ${on}. [chuckles] We'd like that one back.`,
    `[matter-of-fact] ${L.first} led by ${k} after the ${on}. [dry] Not anymore.`,
    `[teasing] Remember ${L.first}'s ${k}-point lead after the ${on}? So does ${L.first}.`,
    `[measured] When we checked in after the ${on}, ${L.first} was ${k} clear. [wincing] It's all gone now.`,
  ])
}

/** Not the last day, three holes or fewer: what the man in second needs on the leader today. */
function roundNeedsLine(c: Ctx, pick: Pick): string | null {
  const b = board(c, c.complete)
  const left = c.n - c.complete
  const [a, s, third] = b.rows
  if (b.leaders.length !== 1 || !s || b.gap > 4 || left < 1) return null
  if (third && third.s === s.s) return null // two chasing: no head-to-head sum
  return pick([
    `[serious] ${s.p.first} needs ${words(b.gap)} on ${a.p.first} to draw level, ${words(b.gap + 1)} to pass.`,
    `[tense] For ${s.p.first}, it's ${words(b.gap)} to tie ${a.p.first} and ${words(b.gap + 1)} to take the round.`,
  ])
}

/**
 * The last day, three holes or fewer: the championship in plain arithmetic. Level → say so, and on
 * the last tee whether the strokes favor anyone ("one hole, straight up"). Otherwise what second
 * needs on first. Only when one man is second; a points tie goes to the tiebreak, so "draw level".
 */
function championshipLine(c: Ctx, pick: Pick, next: number): string[] {
  const st = buildStandings(c.db)
  if (!st.hasCountingRound || st.rows.length < 2) return []
  const [a, b, third] = st.rows
  const left = c.n - c.complete
  const A = first(a.name)
  const B = first(b.name)
  const holesLeft = left === 1 ? 'one hole' : `${words(left)} holes`
  const lines: string[] = []
  const gap = a.total - b.total
  if (third && third.total === b.total && gap > 0) {
    lines.push(`[serious] ${A} leads the championship by ${gap}, with ${listOf(st.rows.filter((r) => r.total === b.total).map((r) => first(r.name)))} tied for second and ${holesLeft} to play.`)
    return lines
  }
  if (gap === 0) {
    const level = st.rows.filter((r) => r.total === a.total).map((r) => first(r.name))
    // Holes already played on the trip: every finished round, plus today's so far.
    const played = c.complete + c.db.rounds.filter((r) => r.status === 'final').reduce((sum, r) => sum + (r.holes_counted ?? 18), 0)
    lines.push(
      left === 1
        ? pick([`[tense] ${listOf(level)} are tied for the championship, and there's one hole left.`, `[dramatic] ${played === 71 ? 'Seventy-one' : played} holes, and nothing between ${listOf(level)}.`])
        : `[tense] ${listOf(level)} are level for the championship, ${holesLeft} to play.`,
    )
    if (left === 1 && level.length === 2) {
      const sh = (id: string) => c.players.find((p) => p.id === id)?.holes.get(next)?.strokesReceived ?? 0
      const [x, y] = [a, b].map((r) => ({ n: first(r.name), s: sh(r.playerId) }))
      lines.push(
        x.s === y.s
          ? x.s === 0
            ? `[tense] Neither gets a shot at the ${ordinalOf(next)}. [dramatic] One hole, straight up, for the Board of Directors Classic.`
            : `[tense] Both get a shot at the ${ordinalOf(next)}. [dramatic] One hole, straight up, for the Board of Directors Classic.`
          : `[tense] ${x.s > y.s ? x.n : y.n} gets a shot at the ${ordinalOf(next)}, ${x.s > y.s ? y.n : x.n} doesn't. [serious] That could be the championship.`,
      )
    }
    return lines
  }
  lines.push(
    pick([
      `[serious] For the championship: ${A} leads ${B} by ${gap}, ${holesLeft} to play. [tense] ${B} needs ${words(gap)} on ${A} to draw level, ${words(gap + 1)} to win it outright.`,
      `[tense] ${A} is ${gap} clear of ${B} for the championship with ${holesLeft} left. [serious] ${B} needs ${words(gap)} to tie and ${words(gap + 1)} to win.`,
    ]),
  )
  return lines
}

/**
 * The week, in one line, only when it's a different story from today: a later round, and the
 * week's leader isn't today's (or the week changed hands today), or the closing holes.
 */
function weekLine(c: Ctx, pick: Pick, phase: CallPhase): string[] {
  if (c.roundNumber <= 1 && phase !== 'turn') return []
  const st = buildStandings(c.db)
  if (!st.hasCountingRound || st.rows.length < 2 || c.roundNumber <= 1) return []
  const roundLead = board(c, c.complete).leaders
  const weekLead = st.rows[0].position === st.rows[1].position ? null : st.rows[0]
  const differs = !weekLead || roundLead.length !== 1 || roundLead[0].id !== weekLead.playerId
  if (!differs && phase !== 'closing' && phase !== 'turn') return []
  return weekStakes(c, pick, false).slice(0, 1)
}

/**
 * The very first tee of the trip (Kyle 2026-10-11): the welcome, the field by full name, the
 * four days, and the whole purse. Only before the first round has a point on the board.
 */
function tournamentOpener(c: Ctx, pick: Pick, daypart: string): string[] | null {
  const rounds = c.db.rounds.filter((r) => r.status !== 'abandoned').sort((a, b) => a.round_number - b.round_number)
  if (rounds[0]?.round_number !== c.roundNumber || rounds.some((r) => r.status === 'final')) return null
  const out: string[] = [
    pick([
      `[warm] Good ${daypart}, everybody, and welcome to the Board of Directors Classic. Streamsong, twenty twenty-seven.`,
      `[warm] Good ${daypart}, and welcome to Streamsong for the Board of Directors Classic, twenty twenty-seven.`,
      `[grand] Good ${daypart}, and welcome to the Board of Directors Classic, twenty twenty-seven, coming to you live, on foot, from somewhere in the dunes of central Florida.`,
      `[upbeat] Good ${daypart} from Streamsong, where the dunes are big, the greens are fast and the handicaps are, let's say, under review. [warm] Welcome to the Board of Directors Classic, twenty twenty-seven.`,
      `[grand] The Board of Directors Classic, twenty twenty-seven, is now in session. Good ${daypart}, and welcome to Streamsong.`,
      `[warm] Good ${daypart}, and welcome to the Board of Directors Classic, twenty twenty-seven. We're live from Streamsong.`,
      `[upbeat] Welcome to Streamsong, everybody, and good ${daypart}. The Board of Directors Classic, twenty twenty-seven, starts now.`,
      `[upbeat] Good ${daypart}, golf fans. The Board of Directors Classic is back, and this year it's at Streamsong.`,
      `[grand] From the sand dunes of central Florida, good ${daypart}, and welcome to the Board of Directors Classic, twenty twenty-seven.`,
    ]),
    pick([
      `[grand] ${cap(words(rounds.length))} rounds. ${cap(words(rounds.length))} courses. ${cap(words(rounds.length))} days. [playful] And ${words(c.players.length)} men who have been talking about this trip for months.`,
      `[grand] ${cap(words(rounds.length))} rounds. ${cap(words(rounds.length))} days. Zero mulligans. [chuckles] Officially.`,
      `[warm] ${cap(words(rounds.length))} rounds, ${words(rounds.length)} days, ${words(c.players.length)} friends, and one trophy.`,
      `[upbeat] ${cap(words(rounds.length))} days of golf, ${words(c.players.length)} men, and a whole lot of walking.`,
      `[confident] ${cap(words(rounds.length))} rounds on foot, ${words(rounds.length)} days in the dunes, and ${words(c.players.length)} men who think this is their year.`,
      `[grand] ${cap(words(rounds.length))} rounds. ${cap(words(c.players.length))} players. One champion. No mulligans.`,
    ]),
  ]
  const field = c.players
    .map((p) => c.db.players.find((x) => x.id === p.id))
    .filter((p): p is NonNullable<typeof p> => !!p)
    .sort((a, b) => a.sort_order - b.sort_order)
    .map((p) => p.name)
  // Returning co-champions first, then everyone else, then the inaugural champion (Kyle 2026-10-24).
  const returning = field.filter((n) => LORE.returning.includes(surname(n)))
  const inaugural = field.filter((n) => surname(n) === LORE.inaugural)
  const host = hostOf(c)
  // Kyle 2026-12-06: when the host is the only man in the field without a title, he is introduced
  // last, and walks into the booth on his own introduction.
  const builder = field.find((n) => surname(n) === LORE.builder)
  const reveal = !!host && !!builder && c.players.some((p) => p.id === host.id) && field.length - returning.length - inaugural.length === 1
  const rest = field.filter((n) => !returning.includes(n) && !inaugural.includes(n) && !(reveal && n === builder))
  const intro = [
    ...(returning.length > 1
      ? [
          pick([
            `[warm] Returning co-champions, ${listOf(returning)}.`,
            `[warm] The returning co-champions, ${listOf(returning)}. [chuckles] One title, two mantels.`,
            `[playful] Back to defend half a title each, the returning co-champions, ${listOf(returning)}.`,
            `[warm] Returning co-champions, ${listOf(returning)}, who shared the title last time thanks to some creative scorekeeping. [chuckles] The app has a tiebreaker now.`,
            `[grand] Sharing the crown from last time, the returning co-champions, ${listOf(returning)}.`,
            `[warm] The defending co-champions, ${listOf(returning)}. [wry] One trophy, two claims.`,
            `[playful] Returning co-champions ${listOf(returning)}, who have been splitting the bragging rights ever since.`,
            `[warm] The returning co-champions, ${listOf(returning)}. [wry] This year, the app breaks ties.`,
          ]),
        ]
      : returning.map((n) => `[warm] Returning champion, ${n}.`)),
    ...rest.map((n) =>
      surname(n) !== LORE.builder ? `${n}.` : pick([
        `${n}.`,
        `[wry] ${n}, still chasing a first title.`,
        `[playful] ${n}, who built the app that's keeping score. The commissioners have reviewed the code. [chuckles] Allegedly.`,
        `[wry] ${n}, the man with the spreadsheet.`,
        `[mock serious] ${n}, commissioner of the scorecard.`,
        `[teasing] ${n}, who swears the app is impartial.`,
        `[teasing] ${n}, who has never finished better than third, and has a plan to fix that.`,
        `[laughs] ${n}, builder of the app, and therefore not to be trusted.`,
      ]),
    ),
    ...inaugural.map((n) =>
      (reveal ? (x: string) => x.replace(/^And (t?)/, (_m, t: string) => (t ? 'T' : '')) : (x: string) => x)(pick([
        `[grand] ${n}, inaugural champion.`,
        `And the inaugural champion, ${n}. [chuckles] The original. Accept no substitutes.`,
        `[grand] ${n}, inaugural champion, and owner of the only title nobody had to share.`,
        `And the first man ever to win this thing, ${n}, inaugural champion.`,
        `[grand] ${n}, the inaugural champion, and the original name on the trophy.`,
        `And ${n}, inaugural champion, who never lets anybody forget it.`,
        `[warm] ${n}, who won the very first one, outright.`,
        `And the man who started it all, ${n}, inaugural champion.`,
      ])),
    ),
  ]
  const fieldLines: string[] = []
  if (field.length > 0) fieldLines.push(`[grand] Let's meet the field. ${intro.join(' ')}`)
  if (reveal && builder) {
    if (!c.mem.spent.has(HOST_REVEAL_KEY)) return mastersOpener(c, builder, returning, inaugural, rest, rounds, daypart)
    fieldLines.push(...hostReveal(c, pick, builder, daypart))
  }

  const weekday = (iso: string) => new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: 'UTC' }).format(new Date(`${iso}T12:00:00Z`))
  const stops = rounds.map((r, i) => {
    const course = c.db.courses.find((x) => x.id === r.course_id)
    const name = course ? courseRef(course.name) : `round ${r.round_number}`
    return i === 0 ? `${name} today` : `${name} on ${weekday(r.date)}`
  })
  if (stops.length > 1)
    out.push(
      pick([
        `[upbeat] Here's the road ahead: ${listOf(stops)}.`,
        `[upbeat] On the docket: ${listOf(stops)}. [chuckles] Pace yourselves.`,
        `[teasing] The itinerary, for those who didn't read it: ${listOf(stops)}.`,
        `[upbeat] The schedule: ${listOf(stops)}. [chuckles] Ibuprofen sold separately.`,
        `[excited] Here's the lay of the land: ${listOf(stops)}.`,
        `[upbeat] The plan: ${listOf(stops)}. [playful] Stretch first.`,
        `[energetic] On the schedule: ${listOf(stops)}.`,
      ]),
    )

  const purse = pursesFor(c)
  const pot = purse.buyInPerPlayerCents * c.players.length
  if (purse.champFirstCents > 0) {
    out.push(
      `[grand] ${pot > 0 ? `${dollars(pot)} on the line. ` : ''}${dollars(purse.champFirstCents)} for the champion, ${dollars(purse.champSecondCents)} for second${
        purse.roundWinnerCents > 0 ? `, and ${dollars(purse.roundWinnerCents)} to whoever wins each round. And on top of the money, every round winner gets a collectible sports card, presented by ${CARD_SPONSOR}` : ''
      }. ${pick([
        '[proud] And for the first time, a brand-new trophy goes to the champion.',
        '[grand] And this year, for the first time, the champion takes home a brand-new trophy.',
        '[playful] And a brand-new trophy for the champion. Somebody clear a shelf.',
      ])} ${pick([
        '[playful] Plus closest to the pin, settled at the nineteenth hole, like gentlemen.',
        '[warm] Closest to the pin is settled in cash at the nineteenth hole, as tradition demands.',
        '[upbeat] Closest to the pin is settled separately, at the nineteenth hole.',
        '[upbeat] Closest to the pin gets paid in cash, after the golf, over a drink.',
        '[wry] Closest to the pin is off the books, and settled like gentlemen at the bar.',
      ])} ${pick([
        '[playful] And yes, the shits are on. All week.',
        '[laughs] And the shits. Always the shits.',
        '[wry] And the shits, which this broadcast will be watching closely.',
      ])}`,
    )
  }
  out.push(...fieldLines)
  return out
}

/**
 * The Masters opener (Kyle 2026-12-30): how the trip opens until Kyle's entrance has been heard.
 * Quiet and completely sincere, about men who don't deserve it; the trophy gets the emphasis, the
 * sponsor its own line. One script, not a pool; a replay after that gets the longer opener above.
 */
function mastersOpener(c: Ctx, builder: string, returning: string[], inaugural: string[], rest: string[], rounds: Db['rounds'], daypart: string): string[] {
  const purse = pursesFor(c)
  const stops = rounds.map((r) => {
    const course = c.db.courses.find((x) => x.id === r.course_id)
    return course ? courseRef(course.name) : `round ${r.round_number}`
  })
  const lastDay = new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: 'UTC' }).format(new Date(`${rounds[rounds.length - 1].date}T12:00:00Z`))
  const field = [
    returning.length > 1 ? `${listOf(returning)}, who return as co-champions.` : returning.length === 1 ? `${returning[0]}, who returns as champion.` : '',
    ...inaugural.map((n) => `${n}, the inaugural champion.`),
    returning.length + inaugural.length > 1 ? '[reverent] Their names are part of the history of this event.' : '',
    ...rest.map((n) => `[warm] ${n}.`),
  ].filter(Boolean)
  return [
    `[gentle] Good ${daypart}, friends.`,
    '[gentle] There are places in golf where time seems to stand still. This is one of them.',
    `[reverent] The ${daypart} light on the dunes. The wind in the tall grass. The quiet belief, in the heart of every man here, that this is the year.`,
    '[grand] Welcome to the Board of Directors Classic, twenty twenty-seven. [pause] [wry] A tradition like several others.',
    `[warm] Over the next ${words(rounds.length)} days, ${listOf(stops)} will ask their questions. [dry] ${cap(words(c.players.length))} men will answer most of them incorrectly.`,
    '[reverent] And at the end of it all, there is a trophy.',
    `[awestruck] A brand-new trophy. [pause] [grand] No man has ever lifted it. [pause] On ${lastDay}, that changes.`,
    ...(purse.champFirstCents > 0 ? [`[warm] The champion will also receive ${dollars(purse.champFirstCents)}. [pause] [reverent] But it's about the trophy.`] : []),
    purse.roundWinnerCents > 0
      ? `[warm] Each day, the winner of the round receives ${dollars(purse.roundWinnerCents)}. [pause] [reverent] And, on top of that, a collectible sports card.`
      : '[warm] Each day, the winner of the round receives a collectible sports card.',
    `[grand] Presented by ${CARD_SPONSOR}.`,
    ...(field.length > 0 ? [`[warm] ${field.join(' ')}`] : []),
    `[gentle] And then, there is ${builder}. [pause] [sympathetic] The only member of the field yet to win this championship. [whispering] Never finished better than third.`,
    ...hostReveal(c, () => '', builder, daypart),
  ]
}

function previewCall(c: Ctx, pick: Pick): string[] {
  const after = roundsAfter(c).length
  const tee = c.detail.round.tee_time
  const hour = tee ? Number(new Intl.DateTimeFormat('en-US', { hour: 'numeric', hour12: false, timeZone: 'America/New_York' }).format(new Date(tee))) : 12
  const daypart = hour < 12 ? 'morning' : 'afternoon'
  const opener = tournamentOpener(c, pick, daypart)
  const out: string[] = opener ?? [
    pick([
      `[warm] Good ${daypart}, and welcome to Streamsong for round ${c.roundNumber}, ${c.courseFull}.`,
      `[warm] Good ${daypart} from ${c.courseFull}, where round ${c.roundNumber} is about to get underway.`,
      `[upbeat] It's round ${c.roundNumber} at Streamsong, and today it's ${c.courseFull}. Good ${daypart}.`,
      `[upbeat] Good ${daypart}, everybody. Round ${c.roundNumber}, ${c.courseFull}. Let's get into it.`,
      `[warm] Welcome back to Streamsong. Round ${c.roundNumber}, on ${c.courseFull}. Good ${daypart}.`,
      `[warm] Good ${daypart}, and welcome back. Round ${c.roundNumber} is on ${c.courseFull}.`,
      `[upbeat] Round ${c.roundNumber}, ${c.courseFull}. Good ${daypart}, everybody.`,
      `[warm] Good ${daypart} from Streamsong. It's round ${c.roundNumber}, and the course is ${c.courseFull}.`,
      `[grand] Welcome to round ${c.roundNumber}. Today we're on ${c.courseFull}. Good ${daypart}.`,
      `[upbeat] Good ${daypart}. Another day, another course. Round ${c.roundNumber}, ${c.courseFull}.`,
    ]),
  ]
  if (tee && c.detail.round.status === 'upcoming') out.push(`[excited] Tee time is ${formatTeeTime(tee)!.replace(/ ET$/, '')}.`)
  if (after === 0 && c.roundNumber > 1) out.push("[serious] It's the last round of the trip. Everything is on the line.")

  // Who gets shots today, most first; the low man plays off scratch.
  const byStrokes = c.players.slice().sort((a, b) => b.strokes - a.strokes)
  const scratch = byStrokes.filter((p) => p.strokes === 0)
  const getting = byStrokes.filter((p) => p.strokes > 0)
  if (getting.length > 0) {
    const parts = getting.map((p, i) => `${p.first} ${i === 0 ? `gets ${plural(p.strokes, 'shot')}` : words(p.strokes)}`)
    out.push(`[energetic] ${listOf(parts)}${scratch.length ? `, and ${listOf(scratch.map((p) => p.first))} ${scratch.length === 1 ? 'plays' : 'play'} off scratch` : ''}.`)
  }

  const week = buildStandings(c.db).rows.some((r) => r.total > 0) ? weekStakes(c, pick, false) : []
  if (week.length > 0) out.push(...week)
  else
    out.push(
      pick([
        '[playful] Nobody has a point yet. Everybody is still a contender, for about one more hour.',
        '[upbeat] Clean slate. Everybody is undefeated. [chuckles] Enjoy it while it lasts.',
        '[wry] Zero points across the board. This is the most even it will ever be.',
        '[playful] Everybody is tied for first. Savor it.',
        '[warm] No points on the board yet. Everybody still believes.',
        '[upbeat] Everybody starts at zero. [chuckles] Nowhere to go but up. Hopefully.',
        '[upbeat] Scores are blank. Hopes are high.',
        '[warm] All square, and nobody has swung a club yet. Enjoy the peace.',
        '[dramatic] Not a point on the board. This is the calm before the storm.',
      ]),
    )
  if (!opener) out.push(...hostPreview(c, pick, after === 0))
  out.push(...upNext(c, 1, pick).map((l, i) => (i === 0 ? l.replace(/^[^,]+, the 1st/, '[excited] First up, the 1st') : l)))
  // On the trip's first tee the host, now in the booth, sends them off.
  const sendOff = opener && opener.some((l) => l.startsWith(HOST)) ? HOST : ''
  out.push(
    sendOff +
    pick([
      '[warm] Fairways and greens, gentlemen.',
      "[upbeat] Hit 'em straight.",
      "[wry] Reminder: an app is keeping score this year, not Kyle. Play away.",
      '[upbeat] Tee it high and let it fly.',
      '[playful] Swing easy, putt confidently, lie modestly.',
      "[upbeat] Let's play some golf.",
      '[warm] Good luck, gentlemen.',
      '[warm] Keep it in the fairway.',
      '[upbeat] Play well, putt better.',
      '[confident] Fire away.',
      '[warm] May the bounces go your way.',
      '[grand] Let the games begin.',
      '[warm] Have fun out there.',
    ]),
  )
  return out
}

/**
 * The round wrap as a highlights show (Kyle 2026-11-11: "like a sports cast. Highlights, jokes",
 * not a readout of the Field Report): the result and the money, how it was won, the play of the
 * day, a word on everyone else, and one for the blooper reel. Everything is derived from the
 * holes; the winner is whoever `resolveRoundWinnerIds` names, as on the recap and Money.
 */
const CARD_SPONSOR = 'Foundation Point Holdings, LLC'

/**
 * Every round winner gets a sports card ON TOP OF the round money, never instead of it
 * (Kyle 2026-12-16), so every take says so. "Collectible" is said in the trip opener only. Always with the sponsor, in full.
 */
function sportsCard(pick: Pick, who: string): string {
  return pick([
    `[grand] And on top of the money, a sports card for ${who}, presented by ${CARD_SPONSOR}.`,
    `[proud] It's not just the money. ${who} also gets a sports card, presented by ${CARD_SPONSOR}.`,
    `[grand] And along with the money, a special presentation. A sports card for ${who}, presented by ${CARD_SPONSOR}. [playful] Keep it in the sleeve.`,
    `[upbeat] Plus, on top of the money, the round winner's sports card for ${who}, presented by ${CARD_SPONSOR}. [chuckles] Mint condition.`,
    `[grand] The money comes with a sports card for ${who}, presented by ${CARD_SPONSOR}. [playful] No trades.`,
    `[proud] And besides the money, the one thing you can't buy: a sports card for ${who}, presented by ${CARD_SPONSOR}.`,
  ])
}

function wrapShow(c: Ctx, pick: Pick): string[] {
  const n = c.n
  const fin = board(c, n)
  const { ids, onCountback } = resolveRoundWinnerIds(c.detail)
  const winners = fin.rows.filter((r) => ids.includes(r.p.id)).map((r) => r.p)
  const w = winners.length === 1 ? winners[0] : null
  const rest = fin.rows.filter((r) => !ids.includes(r.p.id))
  const purse = pursesFor(c)
  const R = `round ${c.roundNumber}`
  const out: string[] = []
  const hp = (p: Pl, h: number) => p.holes.get(h)?.points ?? 0
  const parOf = (h: number) => c.holes.find((x) => x.holeNumber === h)?.par ?? 4

  // ── The result ──
  const top = fin.top
  if (winners.length > 1) {
    const names = listOf(winners.map((p) => p.first))
    out.push(
      pick([
        `[excited] We could not separate them. ${names} share ${R} on ${top} points each.`,
        `[dramatic] A tie at the top. ${names} finish level on ${top}, and not even the countback could split them.`,
        `[impressed] ${names} share the day on ${top} apiece. Nobody blinked.`, `[upbeat] Nothing between them. ${names} split ${R} on ${top}.`, `[excited] ${names}, ${top} points each, and no way to split them. Shared honors.`, `[wry] Call it a draw. ${names} both post ${top} and share ${R}.`,
      ]),
    )
  } else if (w) {
    const x = rest[0]
    const m = x ? top - x.s : 0
    const tiedWith = fin.rows.filter((r) => r.p.id !== w.id && r.s === top).map((r) => r.p.first)
    if (tiedWith.length > 1) {
      const all = listOf([w.first, ...tiedWith])
      out.push(
        pick([
          `[dramatic] ${all} all finished level on ${top}, and ${w.first} takes ${R} on countback. [wincing] Brutal for ${listOf(tiedWith)}.`,
          `[tense] ${cap(words(tiedWith.length + 1))} players level on ${top}: ${all}. The countback goes to ${w.first}.`,
        ]),
      )
    } else if (onCountback || m === 0) {
      const other = fin.rows.find((r) => r.p.id !== w.id && r.s === top)?.p.first ?? x?.p.first ?? ''
      out.push(
        pick([
          `[dramatic] ${w.first} and ${other} finished level on ${top}, and ${w.first} takes ${R} on countback. [wincing] Brutal for ${other}.`,
          `[tense] Dead level on ${top}, and the countback goes to ${w.first}. [chuckles] ${other} will be doing that math all night.`,
          `[dramatic] It took a countback. ${w.first} and ${other} both had ${top}, and ${w.first} gets the nod.`, `[dramatic] ${top} apiece for ${w.first} and ${other}, and the tiebreak goes ${w.first}'s way. [wincing] Cruel game.`, `[dramatic] Level on ${top}, and ${w.first} wins ${R} on the countback. [sympathetic] ${other} lost a round without being beaten.`, `[dramatic] Nothing in it on points. ${w.first} and ${other} both made ${top}, and the countback picked ${w.first}.`,
        ]),
      )
    } else if (m >= 6) {
      out.push(
        pick([
          `[triumphant] ${w.first} wins ${R}, and it wasn't close. [wry] ${top} points, ${m} clear of ${x.p.first}.`,
          `[triumphant] Your winner, by a country mile: ${w.first}, with ${top} points. That's ${m} better than ${x.p.first}.`,
          `[confident] ${w.first} takes ${R} by ${m}. ${x.p.first} came second. [wry] Never really in it, but second.`,
          `[impressed] This one was a rout. ${w.first} made ${top} points, ${m} better than ${x.p.first}.`,
          `[triumphant] ${w.first} ran away with ${R}. ${top} points, and the best of the rest, ${x.p.first}, was ${m} back.`,
          `[wry] Call it what it was: a beating. ${w.first} wins ${R} with ${top}, ${m} clear of ${x.p.first}.`, `[impressed] ${w.first} lapped the field. ${top} points, ${m} ahead of ${x.p.first} in second.`, `[energetic] No drama today. ${w.first} wins ${R} by ${m}, with ${top} points.`, `[wry] ${top} points for ${w.first}, and nobody within ${m - 1}. That's a comfortable day at the office.`, `[chuckles] It was ${w.first} first and everybody else nowhere. ${top} points, ${m} better than ${x.p.first}.`, `[impressed] ${w.first} made this look easy. ${top} points, with ${x.p.first} ${m} back in second.`,
        ]),
      )
    } else if (m <= 2) {
      out.push(
        pick([
          `[excited] ${w.first} wins ${R} by ${m === 1 ? 'a single point' : 'two points'}. ${top} to ${x.s} over ${x.p.first}.`,
          `[excited] A nail-biter on ${c.course}. ${w.first} edges ${x.p.first}, ${top} to ${x.s}.`,
          `[relieved] ${w.first} hangs on. ${top} points, ${plural(m, 'point')} better than ${x.p.first}.`,
          `[excited] ${w.first} takes ${R}, barely. ${top} to ${x.s}, and ${x.p.first} will be replaying one putt all night.`,
          `[excited] It could not have been tighter. ${w.first} ${top}, ${x.p.first} ${x.s}.`, `[excited] ${w.first} by a whisker. ${top} to ${x.s} over ${x.p.first}.`, `[relieved] ${w.first} survives. ${top} points, and ${x.p.first} just ${plural(m, 'point')} short.`, `[relieved] Too close for comfort, but ${w.first} wins ${R}, ${top} to ${x.s} over ${x.p.first}.`, `[impressed] ${x.p.first} pushed it all the way. ${w.first} wins ${R} by ${plural(m, 'point')}, ${top} to ${x.s}.`,
        ]),
      )
    } else {
      out.push(
        pick([
          `[confident] ${w.first} wins ${R} with ${top} points, ${m} clear of ${x.p.first}.`,
          `[triumphant] Your ${R} winner: ${w.first}. ${top} points, ${m} ahead of ${x.p.first}.`,
          `[confident] ${w.first} takes ${c.course}. ${top} points, ${m} better than ${x.p.first}.`,
          `[upbeat] Top of the board, ${w.first} with ${top} points. ${x.p.first} finished ${m} back.`,
          `[confident] ${w.first} gets the win. ${top} points, with ${x.p.first} ${m} behind.`, `[upbeat] ${w.first} is your winner on ${c.course}, with ${top} points, ${m} up on ${x.p.first}.`, `[triumphant] The day belongs to ${w.first}. ${top} points, ${m} clear of ${x.p.first}.`, `[excited] ${cap(R)} goes to ${w.first}, with ${top} points. ${x.p.first} finishes ${m} back.`, `[impressed] A solid day's work from ${w.first}: ${top} points and a ${m}-point win over ${x.p.first}.`, `[confident] ${w.first} wins it, ${top} to ${x.s} over ${x.p.first}.`,
        ]),
      )
    }
  }
  const scoreline = fin.rows.map((r) => `${r.p.first} ${r.s}`).join(', ')
  out.push(pick([`[energetic] Final scores: ${scoreline}.`, `[upbeat] The final board: ${scoreline}.`, `[excited] Here's how they finished: ${scoreline}.`, `[energetic] Final tally: ${scoreline}.`, `[upbeat] On the card: ${scoreline}.`, `[excited] Here are the numbers: ${scoreline}.`, `[energetic] Here's the full board: ${scoreline}.`, `[confident] Your final leaderboard: ${scoreline}.`]))
  if (purse.roundWinnerCents > 0 && w) {
    const $ = dollars(purse.roundWinnerCents)
    out.push(
      pick([
        `[upbeat] That's ${$} to ${w.first}.`,
        `[upbeat] ${$} to ${w.first}. [chuckles] Don't spend it all at the bar.`,
        `[wry] ${w.first} picks up the ${$} round prize, and will be insufferable about it.`,
        `[upbeat] ${w.first} is ${$} richer. [playful] First round tonight is on ${w.first}.`,
        `[upbeat] The ${$} for the day goes to ${w.first}.`,
        `[wry] ${$} for ${w.first}. Easy money, apparently.`,
        `[excited] ${w.first} pockets ${$} for the day.`,
        `[playful] That's worth ${$} to ${w.first}. And at least an hour of gloating.`,
        `[playful] ${$} changes hands, and every dollar of it heads to ${w.first}.`,
        `[energetic] ${w.first} collects the ${$} round prize.`,
      ]),
    )
  }

  if (winners.length > 0) out.push(sportsCard(pick, listOf(winners.map((p) => p.first))))

  // Kyle, asked about the round. Every wrap.
  out.push(...hostWrap(c, pick, winners))

  // ── How it was won: the winner's margin over the best of the rest, hole by hole ──
  const wm: number[] = [0]
  if (w) {
    const others = c.players.filter((p) => p.id !== w.id)
    for (let h = 1; h <= n; h++) wm[h] = pts(w, 1, h) - Math.max(...others.map((p) => pts(p, 1, h)))
  }
  if (w && wm[n] > 0 && c.players.length > 1) {
    let ledFrom = n
    while (ledFrom > 1 && wm[ledFrom - 1] > 0) ledFrom--
    let maxLead = 0
    let maxLeadHole = 0
    let deficit = 0
    let deficitHole = 0
    for (let h = 1; h <= n; h++) {
      if (wm[h] > maxLead) [maxLead, maxLeadHole] = [wm[h], h]
      if (-wm[h] >= deficit && wm[h] < 0) [deficit, deficitHole] = [-wm[h], h]
    }
    const from = ordinalOf(ledFrom)
    // A lead of four or more, given back: that round was not "anybody's until the 17th".
    const early = wm.slice(0, ledFrom).reduce((best, v, h) => (v > best.v ? { v, h } : best), { v: 0, h: 0 })
    if (deficit < 3 && ledFrom > 3 && early.v >= 4) {
      out.push(
        pick([
          `[dramatic] ${w.first} was ${early.v} clear after the ${ordinalOf(early.h)}, let it get away, and only got back in front for good on the ${from}.`,
          `[wry] ${w.first} had to win it twice: ${early.v} up after the ${ordinalOf(early.h)}, caught, and then clear for good from the ${from}.`,
        ]),
      )
    } else if (deficit >= 3) {
      out.push(
        pick([
          `[impressed] And ${w.first} had to come from behind to do it. ${cap(words(deficit))} down after the ${ordinalOf(deficitHole)}, in front for good on the ${from}.`,
          `[dramatic] ${w.first} was ${deficit} back after the ${ordinalOf(deficitHole)} and looked finished. [impressed] ${w.first} wasn't finished. In front for good on the ${from}.`,
          `[impressed] Don't let the final score fool you. ${w.first} trailed by ${deficit} after the ${ordinalOf(deficitHole)} and didn't lead for good until the ${from}.`,
          `[impressed] A comeback. ${w.first} gave the field ${an(deficit)} ${deficit}-point head start through the ${ordinalOf(deficitHole)}, then took it all back by the ${from}.`, `[dramatic] Nobody saw this coming after the ${ordinalOf(deficitHole)}, when ${w.first} was ${deficit} down. ${w.first} was in front for good on the ${from}.`, `[impressed] ${w.first} fell ${deficit} points behind and won anyway. In front for good from the ${from}.`, `[playful] Remember when ${w.first} was ${deficit} back after the ${ordinalOf(deficitHole)}? [teasing] ${w.first} would like everyone to remember.`,
        ]),
      )
    } else if (ledFrom <= 3) {
      const big = maxLead >= wm[n] + 3 ? ` [upbeat] It got as big as ${maxLead} after the ${ordinalOf(maxLeadHole)}.` : ''
      out.push(
        pick([
          `[confident] ${w.first} took the lead on the ${from} and never gave it back.${big}`,
          `[impressed] Wire to wire, near enough. ${w.first} was in front from the ${from} on.${big}`,
          `[wry] ${w.first} went to the front on the ${from}, and that was the last anyone saw of the lead.${big}`,
          `[dramatic] The suspense lasted until the ${from}. [wry] After that it was ${w.first} and daylight.${big}`,
          `[wry] ${w.first} led from the ${from}. Everyone else spent the day looking at ${w.first}'s back.${big}`, `[confident] Once ${w.first} got in front on the ${from}, that was that.${big}`, `[playful] ${w.first} grabbed the lead on the ${from} and kept it in a safe place all day.${big}`, `[excited] Nobody else led after the ${from}. It was ${w.first}'s round almost from the start.${big}`, `[energetic] The last lead change of the day came on the ${from}. That early.${big}`,
        ]),
      )
    } else if (ledFrom >= n - 2) {
      out.push(
        pick([
          `[dramatic] ${w.first} didn't get in front for good until the ${from}. [chuckles] Left it late. Very late.`,
          `[tense] It was anybody's round until the ${from}, when ${w.first} finally got clear.`,
          `[dramatic] This one went down to the wire. ${w.first} only took the lead for good on the ${from}.`,
          `[dramatic] For ${ledFrom - 1} holes nobody could pull away. Then came the ${from}, and ${w.first} finally did.`, `[wry] ${w.first} waited until the ${from} to win it. Dramatic, and unnecessary.`, `[upbeat] It was undecided until the ${from}. ${w.first} picked a good time to get in front.`, `[dramatic] ${w.first} won this one at the death, in front for good only on the ${from}.`,
        ]),
      )
    } else {
      out.push(
        pick([
          `[excited] ${w.first} took the lead for good on the ${from}.`,
          `[confident] From the ${from} on, it was ${w.first}'s round.`,
          `[energetic] The ${from} is where ${w.first} got in front and stayed there.`,
          `[upbeat] It was a contest until the ${from}. Then ${w.first} pulled clear.`, `[confident] ${w.first} got in front on the ${from} and was never caught.`, `[excited] The decisive move came on the ${from}. ${w.first} led the rest of the way.`, `[dramatic] Everything before the ${from} was a fight. Everything after it was ${w.first}.`, `[serious] Circle the ${from} on the card. That's where ${w.first} took over.`,
        ]),
      )
    }
  }

  // ── A callback: the biggest lead we called today, if the man who had it didn't win ──
  const called = [...c.mem.heard].filter((x) => x.gap >= 4 && x.through < n && !ids.includes(x.leaderId)).sort((a, b) => b.gap - a.gap || a.through - b.through)[0]
  const calledKey = `wrap-lead:${c.roundNumber}`
  const L = called ? c.players.find((p) => p.id === called.leaderId) : undefined
  if (called && L && !c.mem.spent.has(calledKey)) {
    c.mem.fired.push(calledKey)
    const d = top - pts(L, 1, n)
    const k = words(called.gap)
    const on = ordinalOf(called.through)
    const end = d === 0 ? 'finished level and lost it on the countback' : `finished ${plural(d, 'point')} back`
    out.push(
      pick([
        `[measured] ${L.first} led by ${k} after the ${on} and ${end}. [wry] In between, we had a golf tournament.`,
        `[wry] We had ${L.first} ${k} clear after the ${on}. ${L.first} ${end}.`,
        `[teasing] Remember ${L.first}, ${k} up after the ${on}? ${cap(end)}.`,
      ]),
    )
  }

  // ── Play of the day, and an honorable mention ──
  interface Play { rank: number; p: Pl; hole: number; kind: string; othersZero: boolean }
  const plays: Play[] = []
  for (const p of c.players)
    for (let h = 1; h <= n; h++) {
      const kind = shotOf(p.holes.get(h))
      const base = kind === 'ace' ? 300 : kind === 'albatross' ? 120 : kind === 'eagle' ? 100 : kind === 'birdieNetEagle' ? 50 : kind === 'netEagle' ? 40 : 0
      if (!base || !kind) continue
      const othersZero = c.players.length > 2 && c.players.every((q) => q.id === p.id || hp(q, h) === 0)
      plays.push({ rank: base + (othersZero ? 10 : 0) + (w && p.id === w.id ? 5 : 0) + hp(p, h), p, hole: h, kind, othersZero })
    }
  plays.sort((a, b) => b.rank - a.rank || a.hole - b.hole)
  const play = plays[0]
  const noun = (k: string) => (k === 'ace' ? 'a hole in one' : k === 'albatross' ? 'a true albatross' : k === 'eagle' ? 'a true eagle' : k === 'birdieNetEagle' ? 'a birdie with a shot in hand' : 'a net eagle')
  if (play) {
    const where = `the par-${parOf(play.hole)} ${ordinalOf(play.hole)}`
    const real = play.kind === 'eagle' || play.kind === 'albatross'
    const isAce = play.kind === 'ace'
    const victims = play.othersZero ? `, while the other ${words(c.players.length - 1)} walk off with nothing` : ''
    const tag = isAce
      ? pick([
          ' [shouting] A hole in one! One swing. Bottom of the cup.',
          ' [excited] A hole in one! We may never see another. Frame the card, frame the ball, frame the glove.',
          ` [excited] A hole in one! [laughs] The drinks tonight are on ${play.p.first}. Those are the rules, and nobody is letting it slide.`,
          ' [awestruck] A hole in one! I still don\'t believe it, and I watched it go in.',
        ])
      : real
      ? pick([' [confident] No strokes. No asterisk.', ' [excited] Not net. A true one.', ' [playful] Somebody frame that scorecard.', ' [chuckles] The handicap committee has questions.', ' [laughs] Drinks are on whoever makes the eagle. That\'s the rule.', ' [proud] That\'s going in the trip history.', ' [impressed] You don\'t see many of those in this group.', ' [chuckles] The scorecard is being laminated.'])
      : pick([` [impressed] ${cap(words(hp(play.p, play.hole)))} points on one hole.`, ` [energetic] ${hp(play.p, play.hole)} points, just like that.`, ` [chuckles] ${cap(words(hp(play.p, play.hole)))} points. Thank you, handicap.`, ` [wry] That's a stroke well spent. ${hp(play.p, play.hole)} points.`, ` [playful] ${cap(words(hp(play.p, play.hole)))} points, and no apology for the stroke.`])
    let line = `${isAce ? pick(['[excited] Play of the day, play of the trip, play of a lifetime.', '[awestruck] There\'s only one play of the day, and it might be the play of the decade.', '[shouting] Stop the show. This is the only highlight that matters.', '[excited] Play of the day. It was never going to be anything else.']) : pick(['[upbeat] Play of the day.', '[excited] The shot of the day.', '[upbeat] Roll the highlight.', '[warm] Your play of the day.', '[excited] To the highlight reel.', '[building excitement] The one they\'ll be talking about tonight.', '[upbeat] Shot of the round.', '[excited] If you only hear about one shot today, make it this one.', '[warm] The moment of the day.', '[upbeat] Cue the replay.'])} ${cap(where)}. ${play.p.first} makes ${noun(play.kind)}${victims}.${tag}`
    if (w && play.p.id === w.id && play.hole > 1) {
      const a = wm[play.hole - 1]
      const b = wm[play.hole]
      if (b - a >= 3 && a > 0)
        line += ` ${pick([`[impressed] ${w.first}'s lead went from ${a} to ${b} on one hole.`, `[excited] One hole, and the lead went from ${a} to ${b}.`, `[confident] That took the lead from ${a} to ${b}.`, `[impressed] Just like that, ${a} became ${b}.`, `[building excitement] The lead was ${a} walking onto the tee and ${b} walking off the green.`])}${b - a >= 4 && b >= wm[n] - 2 ? pick([' [confident] That was the round.', ' [dry] Ballgame.', ' [chuckles] Good night, everybody.', ' [playful] Turn out the lights.', ' [chuckles] Thanks for coming.', '']) : ''}`
      else if (b - a >= 3) line += ` [impressed] That was a ${b - a}-point swing ${w.first}'s way.`
    }
    out.push(line)
    const second = plays.find((x) => x.p.id !== play.p.id && x.rank >= 50)
    if (second) {
      const late = second.hole === n
      const at = late ? 'the last' : `the ${ordinalOf(second.hole)}`
      const quip =
        late && w && second.p.id !== w.id && top - (rest[0]?.s ?? top) >= 3 // "too late to matter" needs a round that was over
          ? pick([' [chuckles] Too late to matter, but it will come up at dinner. Repeatedly.', ' [teasing] Where was that four hours ago?', ' [wry] A little late, but it counts.', ' [chuckles] Saving the best for when it no longer mattered.', ' [wry] Timing is everything, and that wasn\'t it.', ' [wry] The round was gone. The highlight was not.', ' [warm] Something to build on tomorrow.'])
          : pick([' [warm] That one gets mentioned at dinner.', ' [playful] Put it on the fridge.', ' [impressed] Not bad at all.', ' [impressed] In any other round, that leads the show.', ' [warm] A fine consolation prize.', ' [playful] Keep that one for the scrapbook.', ' [wry] Worth a mention, and it got one.'])
      out.push(`${pick(['[warm] Honorable mention:', '[upbeat] Runner-up for play of the day:', '[upbeat] Also on the reel:', '[warm] And a nod to', '[upbeat] Second on the reel:', '[warm] And don\'t forget'])} ${second.p.first}, with ${noun(second.kind)} on ${at}.${quip}`)
    }
  }

  // ── Around the field: one line on everybody who didn't win ──
  const ctp = new Map<string, number>()
  for (const r of c.db.ctp_results) if (r.round_id === c.detail.round.id && r.player_id && c.players.some((p) => p.id === r.player_id)) ctp.set(r.player_id, (ctp.get(r.player_id) ?? 0) + 1)
  const backs = c.players.map((p) => ({ id: p.id, b: pts(p, 10, n) }))
  const usedHooks = new Set<string>()
  let ctpSaid = false
  rest.forEach((r, i) => {
    const p = r.p
    const place = ['first', 'second', 'third', 'fourth', 'fifth'][fin.rows.indexOf(r)] ?? 'next'
    const last = rest.length > 1 && i === rest.length - 1 && r.s < rest[i - 1].s
    const level = i > 0 && rest[i - 1].s === r.s ? rest[i - 1].p.first : null
    const lead = level
      ? pick([`[upbeat] ${p.first} finishes level with ${level} on ${r.s}.`, `[excited] Also on ${r.s}: ${p.first}.`, `[energetic] ${p.first} matches ${level} with ${r.s}.`, `[upbeat] ${p.first} and ${level} couldn't be separated, ${r.s} each.`, `[excited] ${p.first} is right there too, on ${r.s}.`])
      : last
      ? pick([`[sympathetic] ${p.first} brings up the rear on ${r.s}.`, `[wry] And in last, ${p.first}, on ${r.s}.`, `[chuckles] ${p.first} props up the board with ${r.s}.`, `[matter-of-fact] Last place today: ${p.first}, ${r.s} points.`, `[wry] Bringing up the rear: ${p.first}, on ${r.s}.`, `[sympathetic] ${p.first} finishes at the bottom with ${r.s}.`, `[energetic] At the back of the pack, ${p.first}, with ${r.s}.`, `[dry] ${p.first} is last on ${r.s}. Somebody has to be.`])
      : i === 0 && winners.length === 1
        ? pick([`[upbeat] ${p.first} finishes second on ${r.s}.`, `[excited] Second place: ${p.first}, ${r.s} points.`, `[energetic] ${p.first} is the runner-up on ${r.s}.`, `[confident] Best of the rest: ${p.first}, on ${r.s}.`, `[upbeat] ${p.first} takes second with ${r.s}.`, `[teasing] First loser, as the saying goes: ${p.first}, ${r.s} points.`, `[sympathetic] ${p.first} chased all day and finishes second on ${r.s}.`, `[excited] Closest to the winner: ${p.first}, with ${r.s}.`])
        : pick([`[energetic] ${p.first} is ${place} on ${r.s}.`, `[upbeat] ${cap(place)} place: ${p.first}, ${r.s} points.`, `[excited] ${p.first} comes in ${place} with ${r.s}.`, `[energetic] ${p.first} finishes ${place}, ${r.s} points.`, `[upbeat] In ${place}, ${p.first}, on ${r.s}.`, `[excited] ${p.first} ends up ${place}, with ${r.s}.`])
    const f = pts(p, 1, 9)
    const b = pts(p, 10, n)
    const z = zerosIn(p, 1, n)
    const k = ctp.get(p.id) ?? 0
    const rb = realBirdiesIn(p, 1, n)
    const turnGap = w ? pts(w, 1, 9) - f : 0
    const hooks: [string, boolean, () => string][] = [
      ['back', n === 18 && backs.every((x) => x.id === p.id || x.b < b) && turnGap >= 3, () =>
        pick([
          `[impressed] ${p.first} actually won the back nine with ${b}, but gave ${w!.first} ${an(turnGap)} ${turnGap}-point head start at the turn. [wry] You can't do that.`,
          `[impressed] Best back nine of the day, ${b} points. [sympathetic] The trouble was the front, where ${p.first} fell ${turnGap} behind.`,
          `[impressed] ${p.first} outscored everyone coming home, ${b} points. [wry] Shame about the front nine.`,
          `[impressed] ${b} points on the back, more than anybody. [wry] If the round had started on the 10th, ${p.first} is your winner.`, `[impressed] ${p.first} played the back nine in ${b}, the best of the day. [sympathetic] But the front nine left ${p.first} ${turnGap} behind ${w!.first}, and that was the round.`, `[impressed] Nobody beat ${p.first}'s ${b} on the back nine. [chuckles] Unfortunately, all eighteen count.`, `[wry] ${p.first} won the second half, ${b} points. The first half was the issue.`,
        ])],
      ['ctp', k >= 2, () =>
        last
          ? pick([
              `[upbeat] But ${p.first} won ${words(k)} closest to the pins. [chuckles] Last on the card, first to the cash.`,
              `[warm] On the bright side, ${words(k)} closest to the pins. [chuckles] ${p.first} lost the round and still gets paid.`,
              `[wry] ${cap(words(k))} closest to the pins, though. ${p.first} can't score, but ${p.first} can hit a green.`,
              `[sympathetic] Don't feel too bad: ${words(k)} closest to the pins. [chuckles] ${p.first} is running a side business on the par 3s.`, `[wry] Consolation: ${words(k)} closest to the pins. The irons work. [chuckles] Everything else is under review.`, `[playful] ${cap(words(k))} closest to the pins, mind you. ${p.first} is a par 3 specialist trapped in an eighteen-hole game.`, `[wry] ${p.first} did win ${words(k)} closest to the pins, so the wallet is fine even if the scorecard isn't.`,
            ])
          : pick([`[impressed] ${p.first} also owned the par 3s, ${words(k)} closest to the pins.`, `[upbeat] Plus ${words(k)} closest to the pins. The par 3s were ${p.first}'s.`, `[wry] And ${words(k)} closest to the pins, which pays in its own way.`, `[energetic] ${cap(words(k))} closest to the pins on top of that.`, `[playful] And ${words(k)} closest to the pins, for good measure.`, `[impressed] ${p.first} also cleaned up on the par 3s: ${words(k)} closest to the pins.`])],
      ['slow', n === 18 && b - f >= 7, () =>
        pick([
          `[wry] ${f} going out, ${b} coming home. [teasing] Somebody tell ${p.first} the round starts on the 1st.`,
          `[wry] ${f} on the front, ${b} on the back. [chuckles] ${p.first} is a second-half team.`,
          `[wry] A tale of two nines: ${f} out, ${b} back. [teasing] ${p.first} needed nine holes to find the golf course.`,
          `[wry] ${f} on the front nine. ${b} on the back. [chuckles] The warm-up took a while.`, `[wry] ${f} out and ${b} back. [chuckles] The first nine was a practice round, apparently.`, `[playful] ${p.first} woke up at the turn: ${f} going out, ${b} coming in.`, `[wry] ${f}, then ${b}. [teasing] If only somebody had mentioned the front nine counts.`, `[upbeat] A slow start, ${f} on the front, and a strong finish, ${b} on the back. [sympathetic] Too little, too late.`,
        ])],
      ['fade', n === 18 && f - b >= 7, () =>
        pick([
          `[sympathetic] ${f} out, ${b} back. [wry] The legs went somewhere around the turn.`,
          `[wry] ${f} on the front, ${b} on the back. ${p.first} peaked early.`,
          `[sympathetic] Started hot, ${f} going out. Finished cold, ${b} coming in.`,
          `[wincing] ${f} going out, ${b} coming home. The wheels came off at the turn.`,
          `[measured] ${p.first} had it going, ${f} on the front. [wincing] Then came the back nine, and ${b}.`,
          `[wry] ${f}, then ${b}. Two nines, and only one of them was any good.`,
          `[wry] ${f} on the front. ${b} on the back. [chuckles] Somebody left the game at the turn.`,
        ])],
      ['zeros', z >= 3, () =>
        pick([
          `[sympathetic] ${cap(words(z))} zeros on the card. [serious] That's the difference right there.`,
          `[wincing] ${p.first} took ${words(z)} zeros. [dry] You can't win with ${words(z)} zeros.`,
          `[wincing] ${cap(words(z))} holes with nothing on them. [dry] That scorecard has gaps.`,
          `[wry] ${cap(words(z))} zeros. The other holes were fine. There just weren't enough of them.`, `[matter-of-fact] ${cap(words(z))} zeros did the damage.`, `[sympathetic] Take away the ${words(z)} zeros and it's a different day. [dry] Nobody's taking them away.`, `[wry] ${cap(words(z))} blank holes. That's a lot of walking for nothing.`, `[chuckles] ${p.first} left points out there on ${words(z)} holes. All of the points, in fact.`,
        ])],
      ['birdies', rb >= 2, () =>
        pick([`[wry] ${cap(words(rb))} true birdies, though. The golf was in there somewhere.`, `[sympathetic] There were ${words(rb)} true birdies in that. Just not enough around them.`, `[excited] ${cap(words(rb))} true birdies on the card, for what it's worth.`, `[wry] ${cap(words(rb))} true birdies in there, which makes the total harder to explain.`, `[chuckles] ${p.first} did make ${words(rb)} true birdies. The rest of the card let the side down.`, `[warm] Credit where due: ${words(rb)} true birdies.`])],
    ]
    const live = hooks.filter(([, ok]) => ok)
    const hook = live.find(([name]) => !usedHooks.has(name)) ?? live[0]
    if (hook) {
      usedHooks.add(hook[0])
      if (hook[0] === 'ctp') ctpSaid = true
    }
    const tail = hook ? hook[2]() : pick(['[matter-of-fact] Nothing flashy.', `[sympathetic] Not the day ${p.first} wanted.`, '[matter-of-fact] Solid. Not much more to say.', '[wry] A quiet day at the office.', '[dry] No fireworks.', '[wincing] One to forget.', `[sympathetic] ${p.first} will want that one back.`, '[warm] Tomorrow is another day.', '[dry] Nothing to see here.', ''])
    out.push(`${lead} ${tail}`.trim())
  })
  if (!ctpSaid && ctp.size > 0) {
    const list = [...ctp.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([id, k]) => `${c.players.find((p) => p.id === id)?.first ?? ''}, ${words(k)}`)
      .join('. ')
    out.push(pick([`[energetic] Closest to the pins today: ${list}. Settled at the nineteenth hole.`, `[upbeat] On the par 3s: ${list}. That gets settled later.`, `[upbeat] Your closest to the pin winners: ${list}.`, `[excited] The closest to the pin count: ${list}.`, `[energetic] And closest to the pin on the par 3s: ${list}.`]))
  }

  // ── Back nine report cards (Kyle reads them) ──
  if (c.n >= 14) {
    const back = c.players.map((p) => ({ p, s: pts(p, 10, c.n) })).sort((x, y) => y.s - x.s)
    out.push(...reportCards(c, pick, back, c.n - 9, 'back'))
  }
  // ── One for the blooper reel ──
  const bloopers: { rank: number; text: () => string }[] = []
  if (w && zerosIn(w, 1, n) === 1 && hp(w, n) === 0 && n > 1) {
    const safe = wm[n - 1] >= 5
    bloopers.push({
      rank: 9,
      text: () =>
        pick([
          safe
            ? `[chuckles] ${w.first} went ${n - 1} holes without a zero, then took one on the last with the round already won. [playful] We're calling it a victory lap.`
            : `[chuckles] ${w.first} went ${n - 1} holes without a zero, then took one on the last and made everybody sweat.`,
          `[wry] ${w.first}'s only zero of the day came on the last hole. [teasing] Already thinking about dinner.`,
          `[matter-of-fact] ${cap(words(n - 1))} holes of points for ${w.first}, and then a zero on the ${ordinalOf(n)}. [teasing] Showboating.`,
          `[wry] ${w.first} was perfect for ${n - 1} holes and then took a zero on the last. [teasing] Nobody is perfect. ${w.first} came close and then didn't.`, `[matter-of-fact] ${w.first} put points on ${n - 1} straight holes and then took a zero on the ${ordinalOf(n)}. The only blemish on the card.`, `[chuckles] The winner's lowlight: a zero on the last hole, the only one ${w.first} took all day.`,
        ]),
    })
  }
  for (const p of c.players) {
    let run = 0
    let best = 0
    let bestEnd = 0
    for (let h = 1; h <= n; h++) {
      run = hp(p, h) === 0 && p.holes.get(h)?.completed ? run + 1 : 0
      if (run > best) [best, bestEnd] = [run, h]
    }
    if (best >= 3)
      bloopers.push({
        rank: 5 + best,
        text: () =>
          pick([
            `[wincing] ${p.first} took zeros on ${words(best)} straight, from the ${ordinalOf(bestEnd - best + 1)} to the ${ordinalOf(bestEnd)}. [dry] We will not be showing the replay.`,
            `[wincing] ${cap(words(best))} straight zeros for ${p.first}, starting on the ${ordinalOf(bestEnd - best + 1)}. [sympathetic] The less said, the better.`,
            `[sarcastic] ${p.first}, the ${ordinalOf(bestEnd - best + 1)} through the ${ordinalOf(bestEnd)}: nothing, nothing, and more nothing. [dry] Moving on.`,
            `[wry] Somewhere between the ${ordinalOf(bestEnd - best + 1)} and the ${ordinalOf(bestEnd)}, ${p.first} stopped playing golf. ${cap(words(best))} zeros in a row.`, `[wincing] ${p.first} went ${words(best)} holes without a point, the ${ordinalOf(bestEnd - best + 1)} through the ${ordinalOf(bestEnd)}. [chuckles] A stretch best left unmentioned, so here it is.`, `[wincing] ${cap(words(best))} in a row with nothing for ${p.first}, ending on the ${ordinalOf(bestEnd)}. [dry] Mercifully.`, `[laughs] From the ${ordinalOf(bestEnd - best + 1)} to the ${ordinalOf(bestEnd)}, ${p.first} contributed ${words(best)} zeros and some colorful language.`,
          ]),
      })
    let ups = 0
    for (let h = 1; h <= n; h++) if (p.holes.get(h)?.pickedUp) ups++
    if (ups >= 2)
      bloopers.push({
        rank: 4 + ups,
        text: () => pick([`[chuckles] ${p.first} picked up ${words(ups)} times. The ball spent more time in the pocket than on the green.`, `[sarcastic] ${cap(words(ups))} pick-ups for ${p.first}. Pace of play has never been better.`, `[dry] ${p.first} picked up on ${plural(ups, 'hole')}. Knowing when to quit is a skill.`, `[wry] ${cap(words(ups))} times ${p.first} decided the hole had won. Fair enough.`, `[chuckles] ${p.first} and the golf ball called a truce on ${plural(ups, 'hole')}.`]),
      })
  }
  for (let h = 1; h <= n; h++) {
    if (play && play.hole === h) continue
    const victims = c.players.filter((p) => p.holes.get(h)?.completed && hp(p, h) === 0)
    if (victims.length >= 3 && c.players.length >= 3) {
      const names = victims.length === c.players.length ? 'the whole group' : listOf(victims.map((p) => p.first))
      bloopers.push({
        rank: 6 + victims.length,
        text: () => pick([`[wincing] The ${ordinalOf(h)} claimed ${words(victims.length)} victims: zeros for ${names}.`, `[sympathetic] Nobody wants to talk about the ${ordinalOf(h)}. Zeros for ${names}.`, `[chuckles] The par-${parOf(h)} ${ordinalOf(h)} owes this group an apology. Zeros for ${names}.`, `[wry] Somebody should report the ${ordinalOf(h)}. It took every point from ${names}.`, `[laughs] The ${ordinalOf(h)} was a crime scene. Zeros for ${names}.`]),
      })
      break
    }
  }
  for (let h = 1; h <= n; h++)
    for (const x of blowUps(c, h))
      bloopers.push({
        rank: 8 + x.over,
        text: () =>
          pick([
            `[wincing] ${x.p.first} made ${an(x.gross)} ${x.gross} on the par-${parOf(h)} ${ordinalOf(h)}. ${cap(an(x.gross))} ${x.gross}. [dry] We have the scorecard.`,
            `[wincing] The par-${parOf(h)} ${ordinalOf(h)}, where ${x.p.first} needed ${x.gross} shots. [chuckles] ${x.p.first} is probably still playing it.`,
            `[deadpan] ${x.p.first}, the ${ordinalOf(h)}, ${an(x.gross)} ${x.gross}. [dry] No further questions.`,
            `[wincing] ${cap(an(x.gross))} ${x.gross} for ${x.p.first} on the ${ordinalOf(h)}. [dry] That's ${words(x.over)} over par on one hole, for those counting. [chuckles] ${x.p.first} was counting.`, `[wincing] We need to talk about the ${ordinalOf(h)}, where ${x.p.first} made ${an(x.gross)} ${x.gross}. [dry] Actually, we don't. ${x.p.first} would prefer we didn't.`, `[upbeat] ${x.p.first} took ${x.gross} on the ${ordinalOf(h)}. The hole is a par ${parOf(h)}. [dry] Just for reference.`, `[sympathetic] The ${ordinalOf(h)} beat up ${x.p.first}, to the tune of ${x.gross} shots.`,
          ]),
      })
  const blooper = bloopers.sort((a, b) => b.rank - a.rank)[0]
  if (blooper) out.push(`${pick(['[chuckles] From the blooper reel.', '[wry] Not on the highlight reel.', '[playful] And now the lowlight.', '[chuckles] One for the blooper reel.', '[wry] And the moment nobody asked to relive.', '[playful] Now for something less flattering.', '[chuckles] The lowlight of the day.', '[wry] Not everything was pretty.'])} ${blooper.text()}`)
  return out
}

function finalCall(c: Ctx, pick: Pick): string[] {
  if (roundsAfter(c).length === 0) return tripFinale(c, pick)
  const out: string[] = [pick([
      `[upbeat] Live from ${c.course}, where round ${c.roundNumber} is in the books. Let's go to the highlights.`,
      `[upbeat] Round ${c.roundNumber} on ${c.course} is final, and we have highlights, lowlights, and a winner.`,
      `[grand] Welcome to the round ${c.roundNumber} post-game show, live from ${c.course}.`,
      `[upbeat] From ${c.course}, this is the round ${c.roundNumber} post-game show. [wry] Somebody played well. Not everybody.`,
      `[warm] Scorecards are signed on ${c.course}. Here's your round ${c.roundNumber} highlight show.`,
      `[upbeat] That's a final on ${c.course}. Round ${c.roundNumber}: the good, the bad, and the ugly.`,
      `[excited] Here's how round ${c.roundNumber} went on ${c.course}.`,
      `[energetic] Round ${c.roundNumber} is done on ${c.course}, and here's the final word.`,
      `[upbeat] Round ${c.roundNumber} on ${c.course} is in the books. Here's how it went.`,
      `[upbeat] That's a wrap on ${c.course}. Let's run it back.`,
      `[warm] Your round ${c.roundNumber} recap, from ${c.course}.`,
      `[playful] Round ${c.roundNumber} on ${c.course} is done. Here's the tape, unedited, no matter who asks.`,
      `[upbeat] Round ${c.roundNumber} on ${c.course}, in the books. Here's the story.`,
      `[upbeat] That's round ${c.roundNumber} done on ${c.course}. Let's go back through it.`,
      `[warm] The round ${c.roundNumber} wrap from ${c.course}.`,
      `[excited] Round ${c.roundNumber} is over on ${c.course}. Here's how it unfolded.`,
      `[grand] From ${c.course}, the full story of round ${c.roundNumber}.`,
      `[upbeat] Round ${c.roundNumber} at ${c.course} is over. Here's the replay.`,
    ])]
  out.push(...wrapShow(c, pick))
  out.push(...(weekWrap(c, pick) ?? weekStakes(c, pick, true)))
  const next = roundsAfter(c)[0]
  if (next) {
    const course = c.db.courses.find((x) => x.id === next.course_id)
    const tee = formatTeeTime(next.tee_time)
    out.push(`[energetic] Next up: ${course ? courseRef(course.name) : `round ${next.round_number}`}${tee ? `, at ${tee.replace(/ ET$/, '')}` : ''}.`)
  }
  out.push(pick([
      "[warm] That's the round.",
      "[warm] That's the round. [laughs] Somebody's buying.",
      "[upbeat] That's the round. See you at the nineteenth hole.",
      "[upbeat] That's the round. [playful] Ice the back, check the shits.",
      "[upbeat] That's the round. [laughs] Somebody update the shits.",
      "[warm] That's the round. [chuckles] The stories will get better by dinner.",
      "[warm] That's the round. [wry] What happens on the course gets exaggerated at dinner.",
      "[relaxed] That's the round. Showers, then stories.",
      "[upbeat] That's the round. Time to settle up.",
      "[relaxed] That's the round. Feet up, drinks in hand.",
      "[warm] That's the round. Tomorrow is a new day.",
      "[warm] That's the round. [playful] Go stretch something.",
      "[warm] That's the round. [wry] Well played, mostly.",
    ]))
  return out
}

/**
 * After the final putt of the trip (Kyle 2026-10-11): the champion, how the last round ended, the
 * final standings, all the money, the closest-to-the-pin king, and the goodbye. Plays
 * in place of the normal wrap when the last round of the trip is complete.
 */
function tripFinale(c: Ctx, pick: Pick): string[] {
  const st = buildStandings(c.db)
  const rows = st.rows
  if (rows.length < 2) return []
  const fullName = (id: string) => c.db.players.find((p) => p.id === id)?.name ?? 'Unknown'
  const short = (id: string) => first(fullName(id))
  const rounds = c.db.rounds.filter((r) => r.status !== 'abandoned').sort((a, b) => a.round_number - b.round_number)
  const totalHoles = rounds.reduce((sum, r) => sum + (r.holes_counted ?? 18), 0)
  const champs = rows.filter((r) => r.position === 1)
  const runnerUp = rows.find((r) => r.position > 1) ?? null
  const margin = runnerUp ? champs[0].total - runnerUp.total : 0
  const out: string[] = []

  out.push(
    pick([
      `[grand] That's it. ${totalHoles} holes. The Board of Directors Classic, twenty twenty-seven, is in the books.`,
      `[grand] And that, ladies and gentlemen, is the Board of Directors Classic, twenty twenty-seven. ${totalHoles} holes, and it's over.`,
      `[excited] It's over. ${totalHoles} holes, and the Board of Directors Classic, twenty twenty-seven, has a winner.`,
      `[grand] ${totalHoles} holes later, the Board of Directors Classic, twenty twenty-seven, is complete.`,
      `[warm] That's the last hole of the trip. ${totalHoles} holes, all done.`,
      `[grand] And just like that, it's over. ${totalHoles} holes of the Board of Directors Classic, twenty twenty-seven.`,
    ]),
  )

  // A finish within three points was decided on the last hole whether or not anything "happened"
  // there, so it always gets a call: where the two stood for the WEEK on the last tee, and what
  // each made. It plays after the champion is named. Otherwise the last hole is called only if
  // it had something in it.
  let closing = ''
  const cp = champs.length === 1 ? c.players.find((p) => p.id === champs[0].playerId) : undefined
  const rp = runnerUp ? c.players.find((p) => p.id === runnerUp.playerId) : undefined
  if (cp && rp && margin >= 1 && margin <= 3) {
    const made = (p: Pl) => {
      const hr = p.holes.get(c.n)
      const kind = shotOf(hr)
      return kind && kind !== 'blank' ? SHOT[kind].noun : (hr?.points ?? 0) === 2 ? 'a net par' : (hr?.points ?? 0) === 1 ? 'a net bogey' : 'a zero'
    }
    const a = cp.holes.get(c.n)?.points ?? 0
    const b = rp.holes.get(c.n)?.points ?? 0
    const before = margin - (a - b) // the champion's lead for the week standing on the last tee
    const on = ordinalOf(c.n)
    const [C, R] = [cp.first, rp.first]
    closing =
      before < 0
        ? pick([
            `[excited] And it turned over on the very last hole. ${R} stood on the ${on} tee ${plural(-before, 'point')} ahead for the week. [awestruck] ${C} made ${made(cp)}, ${R} made ${made(rp)}, and the trip changed hands.`,
            `[tense] ${R} had it. ${cap(plural(-before, 'point'))} up for the week with one hole to play. [dramatic] Then ${C} made ${made(cp)} on the ${on}, ${R} made ${made(rp)}, and it was gone.`,
            `[excited] Stolen on the last. ${R} led the week by ${-before} on the ${on} tee. ${cap(made(cp))} for ${C}, ${made(rp)} for ${R}, and a new champion.`,
          ])
        : before === 0
          ? pick([
              `[tense] They came to the ${on} tee dead level for the week. ${C} made ${made(cp)}. ${R} made ${made(rp)}. [dramatic] That was the whole trip.`,
              `[dramatic] ${totalHoles - 1} holes could not separate ${C} and ${R}. The last one did: ${made(cp)} for ${C}, ${made(rp)} for ${R}.`,
              `[tense] All square for the week on the last tee. [dramatic] ${C} made ${made(cp)} on the ${on}, ${R} made ${made(rp)}, and that settled everything.`,
            ])
          : a >= b
            ? pick([
                `[tense] It went to the last hole. ${C} came to the ${on} tee ${plural(before, 'point')} ahead for the week and made ${made(cp)}. ${R} made ${made(rp)}, and it was not enough.`,
                `[tense] ${R} needed something on the ${on}, ${plural(before, 'point')} back for the week. ${R} made ${made(rp)}. [relieved] ${C} made ${made(cp)}, and held on.`,
                `[tense] Just ${plural(before, 'point')} in it on the last tee. ${C} made ${made(cp)} on the ${on}, ${R} made ${made(rp)}, and the lead survived.`,
              ])
            : pick([
                `[excited] ${R} made it interesting. ${cap(made(rp))} on the ${on} to ${made(cp)} for ${C}, and ${an(before)} ${before}-point lead for the week came down to ${margin}. [sympathetic] One hole too few.`,
                `[tense] It nearly got away. ${C} led the week by ${before} on the last tee, made ${made(cp)}, and watched ${R} make ${made(rp)}. [relieved] ${C} survives by ${margin}.`,
                `[measured] ${R} took ${words(b - a)} back on the ${on}, ${made(rp)} to ${made(cp)}, but ran out of holes. [sympathetic] ${cap(plural(margin, 'point'))} short.`,
              ])
  }
  // Only what happened on the hole. holeCall also says who leads the DAY, and read here, a line
  // before the champion is named, that sounded like the wrong player had won the trip.
  const lastHole = closing
    ? ''
    : (holeCall(c, c.n, pick).match(/[^.!?]+[.!?]+/g) ?? [])
        .map((x) => x.trim())
        .filter((x) => !saysLead(x) && !/\bcushion|breathing room|caught|draws? level|goes past\b/i.test(x))
        .join(' ')
  if (lastHole) out.push(`${pick(['[serious] The last hole of the trip.', '[dramatic] One last hole to report.', '[serious] And the final hole.', '[dramatic] The last word from the course.', '[upbeat] One more hole to call.', '[serious] Before the trophy, the final hole.'])} ${lastHole}`)

  // The week round by round: cumulative totals, and who led alone on points after each round.
  const played = rounds.filter((r) => r.status === 'final' || r.round_number === c.roundNumber)
  const whereOf = (i: number) => {
    const course = c.db.courses.find((x) => x.id === played[i].course_id)
    return course ? courseRef(course.name) : `round ${played[i].round_number}`
  }
  const cum = new Map<string, number[]>()
  for (const r of rows) {
    let t = 0
    cum.set(r.playerId, played.map((pr) => (t += r.byRound.find((e) => e.roundNumber === pr.round_number && e.counts)?.points ?? 0)))
  }
  const leadAfter = played.map((_, i) => {
    const xs = rows.map((r) => ({ id: r.playerId, t: cum.get(r.playerId)![i] })).sort((a, b) => b.t - a.t)
    return xs.length > 1 && xs[0].t > xs[1].t ? xs[0].id : null
  })

  // The champion.
  if (champs.length > 1) {
    out.push(`[triumphant] We have co-champions! ${listOf(champs.map((r) => fullName(r.playerId)))} share the title, level after every tiebreaker.`)
  } else {
    const champ = champs[0]
    out.push(pick([`[triumphant] ${fullName(champ.playerId)} is your champion!`, `[grand] Your champion of the Board of Directors Classic… ${fullName(champ.playerId)}!`, `[triumphant] Ladies and gentlemen, your champion: ${fullName(champ.playerId)}!`, `[excited] Pop the champagne, or at least the light beer. ${fullName(champ.playerId)} is your champion!`, `[triumphant] And the champion of the Board of Directors Classic, twenty twenty-seven: ${fullName(champ.playerId)}!`, `[grand] ${fullName(champ.playerId)}, champion!`, `[triumphant] Raise a glass. ${fullName(champ.playerId)} is your champion!`, `[excited] The new champion of the Board of Directors Classic: ${fullName(champ.playerId)}!`]))
    const how = st.tiebreakNote?.match(/leads on (.*)\.$/)?.[1]
    if (margin === 0 && how) out.push(`[dramatic] Level on points with ${short(runnerUp!.playerId)}, and ${short(champ.playerId)} wins it on ${how}. [incredulous] You cannot make this up.`)
    else if (margin === 1) out.push(`[tense] One point. ${totalHoles} holes, and it comes down to one point.`)
    else if (margin <= 3) out.push(`[tense] ${cap(words(margin))} points. A photo finish over ${totalHoles} holes.`)
    else if (margin >= 10) out.push(`[impressed] ${margin} points clear. [awestruck] That wasn't a tournament, that was a statement.`)
    else out.push(pick([`[confident] ${short(champ.playerId)} wins it by ${margin}${played.length < 2 || leadAfter[played.length - 2] === champ.playerId ? ', and it was never really in doubt' : ''}.`, `[warm] ${short(champ.playerId)} wins it by ${margin}. Earned, every point of it.`, `[playful] ${short(champ.playerId)} wins by ${margin}. Bragging rights secured for a full calendar year.`, `[confident] ${short(champ.playerId)} wins by ${margin}. Clean, clear, and well earned.`, `[warm] ${short(champ.playerId)} by ${margin}. A deserving champion.`, `[playful] ${short(champ.playerId)} takes it by ${margin}. Somebody get the trophy polished.`]))
    if (closing) out.push(closing)
    // How the week was won: wire to wire, taken for good on a given day, or only on the last one.
    const L = played.length - 1
    if (L >= 1 && leadAfter[L] === champ.playerId) {
      const C = short(champ.playerId)
      const mine = cum.get(champ.playerId)!
      const behind = played.map((_, i) => Math.max(...rows.filter((r) => r.playerId !== champ.playerId).map((r) => cum.get(r.playerId)![i])) - mine[i])
      let good = L
      while (good > 0 && leadAfter[good - 1] === champ.playerId) good--
      const firstLed = leadAfter.indexOf(champ.playerId)
      let maxDef = 0
      let maxDefAt = 0
      behind.forEach((d, i) => {
        if (i < L && d > maxDef) [maxDef, maxDefAt] = [d, i]
      })
      if (good === 0) {
        out.push(
          pick([
            `[impressed] ${C} led after every one of the ${words(played.length)} rounds. [triumphant] Wire to wire.`,
            `[impressed] ${C} was in front after day one and stayed there all week.`,
            `[confident] Nobody else led at the end of a single round. It was ${C}'s week from ${whereOf(0)} on.`,
          ]),
        )
      } else if (good === L) {
        const d = behind[L - 1]
        out.push(
          firstLed < L
            ? pick([
                `[dramatic] ${C} had the lead, lost it, and came into the last day ${d > 0 ? `${d} back` : 'level'}. [triumphant] ${C} leaves as champion.`,
                `[dramatic] A week of swings for ${C}: in front after ${whereOf(firstLed)}, ${d > 0 ? `${d} behind` : 'level'} going into ${whereOf(L)}, and champion at the end of it.`,
                `[dramatic] ${C} led this week, gave it away, and took it back on the final day.`,
              ])
            : behind.slice(0, L).some((x) => x <= 0)
            ? pick([
                `[excited] ${C} never had the week alone until the last day. ${d > 0 ? `${cap(words(d))} back` : 'Level'} going into ${whereOf(L)}, and champion coming out of it.`,
                `[dramatic] ${C} shared the lead this week but never owned it, not until the final day${d > 0 ? `, from ${d} back` : ''}.`,
              ])
            : pick([
                `[energetic] ${C} did not lead the week until the last day. ${d > 0 ? `${cap(words(d))} back` : 'Level'} going into ${whereOf(L)}, and champion coming out of it.`,
                `[impressed] ${C} trailed all week and won it on the final day${d > 0 ? `, from ${d} back` : ''}.`,
                `[dramatic] For ${L === 1 ? 'a day' : `${words(L)} days`} somebody else led. On the last one, ${C} took it${d > 0 ? `, making up ${d}` : ''}.`,
              ]),
        )
      } else {
        const tail = maxDef > 0 && maxDefAt < good ? ` after being ${maxDef} back at the end of ${whereOf(maxDefAt)}` : ''
        out.push(
          pick([
            `[confident] ${C} took the lead for good on ${whereOf(good)}${tail}, and never gave it up.`,
            `[upbeat] The week turned on ${whereOf(good)}. ${C} went in front there${tail} and stayed in front.`,
            `[confident] ${C} has led since ${whereOf(good)}${tail}. Nobody got back in front.`,
          ]),
        )
      }
    }
  }

  out.push(`[excited] Final standings. ${rows.map((r) => `${short(r.playerId)}, ${r.total}`).join('. ')}.`)
  // The money: 1st and 2nd (only when the places are clean), then who took each round.
  const purse = pursesFor(c)
  if (champs.length === 1 && runnerUp && purse.champFirstCents > 0 && rows.filter((r) => r.position === runnerUp.position).length === 1) {
    out.push(`[excited] ${dollars(purse.champFirstCents)} to the champion. ${dollars(purse.champSecondCents)} to ${short(runnerUp.playerId)}${margin === 0 ? ', level on points and second on the tiebreak' : margin <= 2 ? `, who will be thinking about ${margin === 1 ? 'that one point' : 'those points'} until next February` : ''}.`)
  }
  const kyleFinal = hostFinale(c, pick, rows)
  out.push(...kyleFinal.lines)
  const roundWins = new Map<string, string[]>()
  for (const r of rounds) {
    if (r.status !== 'final' && r.round_number !== c.roundNumber) continue
    const detail = buildRoundDetail(r.round_number, c.db)
    if (!detail) continue
    const { ids } = resolveRoundWinnerIds(detail)
    if (ids.length !== 1) continue
    const course = c.db.courses.find((x) => x.id === r.course_id)
    roundWins.set(ids[0], [...(roundWins.get(ids[0]) ?? []), course ? courseRef(course.name) : `round ${r.round_number}`])
  }
  if (roundWins.size > 0 && rounds.length > 1) {
    const parts = [...roundWins.entries()].map(([id, cs]) => `${short(id)} took ${listOf(cs)}`)
    out.push(`[energetic] Round by round: ${listOf(parts)}${purse.roundWinnerCents > 0 ? `, at ${dollars(purse.roundWinnerCents)} a round` : ''}.`)
    out.push(`[grand] And on top of the money, every round winner takes home a sports card, presented by ${CARD_SPONSOR}.`)
  }

  // ── The trip's highlight reel: every round's holes, read once ──
  const RANK: Record<string, number> = { albatross: 120, eagle: 100, birdieNetEagle: 50, netEagle: 40 }
  let playOfTrip: { who: string; kind: string; hole: number; par: number; where: string; rank: number } | null = null
  let worst: { who: string; gross: number; over: number; hole: number; par: number; where: string } | null = null
  let aces = 0
  const zeros = new Map<string, number>()
  const days = new Map<string, { pts: number; where: string }[]>()
  for (const r of rounds) {
    if (r.status !== 'final' && r.round_number !== c.roundNumber) continue
    const detail = buildRoundDetail(r.round_number, c.db)
    const course = c.db.courses.find((x) => x.id === r.course_id)
    const where = course ? courseRef(course.name) : `round ${r.round_number}`
    const playing = (detail?.players ?? []).filter((q) => q.status === 'playing')
    const wonRound = detail ? resolveRoundWinnerIds(detail).ids : []
    for (const p of detail?.players ?? []) {
      if (p.status !== 'playing') continue
      days.set(p.playerId, [...(days.get(p.playerId) ?? []), { pts: p.totalPoints, where }])
      for (const hr of p.holeResults) {
        if (!hr.completed) continue
        if ((hr.points ?? 0) === 0) zeros.set(p.playerId, (zeros.get(p.playerId) ?? 0) + 1)
        const kind = shotOf(hr)
        if (kind === 'ace') {
          aces++
          out.push(`${aces === 1 ? '[excited] Play of the trip, and it was never going to be anything else:' : '[shouting] And another one:'} ${first(p.name)} made a hole in one on the ${ordinalOf(hr.holeNumber)} at ${where}. [shouting] A hole in one!`)
        } else if (kind && RANK[kind]) {
          // Between like shots, the one that mattered: it left the rest of the group with nothing,
          // or it was made by the player who went on to win that round (the wrap's own rule).
          const alone = playing.length > 2 && playing.every((q) => q.playerId === p.playerId || (q.holeResults.find((x) => x.holeNumber === hr.holeNumber)?.points ?? 0) === 0)
          const rank = RANK[kind] + (hr.points ?? 0) + (alone ? 10 : 0) + (wonRound.includes(p.playerId) ? 5 : 0)
          if (!playOfTrip || rank > playOfTrip.rank) playOfTrip = { who: first(p.name), kind, hole: hr.holeNumber, par: hr.par, where, rank }
        }
        if (!hr.pickedUp && hr.grossStrokes !== null && hr.grossStrokes - hr.par >= 4 && (!worst || hr.grossStrokes - hr.par > worst.over))
          worst = { who: first(p.name), gross: hr.grossStrokes, over: hr.grossStrokes - hr.par, hole: hr.holeNumber, par: hr.par, where }
      }
    }
  }
  if (aces === 0 && playOfTrip) {
    const pt = playOfTrip
    out.push(`${pick(['[excited] Play of the trip:', '[upbeat] The shot of the week:', '[excited] Your play of the trip:', '[warm] The highlight of the whole week:', '[warm] The one shot we are taking home:', '[upbeat] Shot of the trip:'])} ${pt.who}, ${SHOT[pt.kind].noun} on the par-${pt.par} ${ordinalOf(pt.hole)} at ${pt.where}.${pick([' [chuckles] We\'ll be talking about that one for a while.', ' [warm] That one comes home with us.', ' [proud] Put it in the trip history.', ' [confident] Nobody topped it.', ' [impressed] The best thing anyone hit all week.', ''])}`)
  }
  // Everyone else's week in a line, each from a different angle so three in a row don't read as
  // the same sentence: led the week and lost it, a trend, a strong or weak last day, a slow first
  // day, steady all week, and only then the plain best day / worst day. A player with no angle
  // left is skipped; the standings already named everyone.
  if (played.length > 1) {
    const usedAngles = new Set<string>()
    const PLACE = ['first', 'second', 'third', 'fourth', 'fifth']
    rows.forEach((r, idx) => {
      if (champs.includes(r)) return
      const ds = days.get(r.playerId) ?? []
      if (ds.length < 2) return
      const who = short(r.playerId)
      const hi = ds.reduce((x, y) => (y.pts > x.pts ? y : x))
      const lo = ds.reduce((x, y) => (y.pts < x.pts ? y : x))
      const lastDay = ds[ds.length - 1]
      const scores = ds.map((d) => d.pts).join(', ')
      const ledOn = played.map((_, i) => i).filter((i) => i < played.length - 1 && leadAfter[i] === r.playerId)
      const up = ds.length >= 3 && ds.every((d, i) => i === 0 || d.pts > ds[i - 1].pts)
      const down = ds.length >= 3 && ds.every((d, i) => i === 0 || d.pts < ds[i - 1].pts)
      const angles: [string, number, () => string][] = []
      if (ledOn.length)
        angles.push(['led', 30, () => {
          const courses = listOf(ledOn.map(whereOf))
          const place = PLACE[idx] ?? 'down the board'
          return pick([`[sympathetic] ${who} led the week after ${courses} and finished ${place}. [wincing] That one will sting.`, `[upbeat] ${who} had this trip in hand after ${courses}. [sympathetic] And let it slip. ${who} finishes ${place}.`, `[excited] After ${courses}, ${who} was the leader. [dry] It didn't last.`])
        }])
      if (up) angles.push(['trend', 24, () => pick([`[impressed] ${who} got better every single day: ${scores}. [playful] One more round and who knows.`, `[warm] ${who} improved every day of the trip, from ${ds[0].pts} to ${lastDay.pts}.`, `[wry] ${who} went the right way all week: ${scores}. Just started too far back.`])])
      if (down) angles.push(['trend', 24, () => pick([`[wry] ${who} went the wrong way all week: ${scores}.`, `[sympathetic] ${who} peaked on day one with ${ds[0].pts}, and it was downhill from there to ${lastDay.pts}.`, `[wincing] Every day a little worse for ${who}: ${scores}.`])])
      if (hi === lastDay && ds.every((d) => d === hi || hi.pts - d.pts >= 3))
        angles.push(['finish', 16, () => pick([`[warm] ${who} saved the best for last: ${hi.pts} on ${hi.where}.`, `[wry] ${who} found it on the final day, ${hi.pts} on ${hi.where}. A few days too late.`, `[wry] ${who}'s best round was the last one, ${hi.pts}. [chuckles] Typical.`])])
      if (lo === lastDay && ds.every((d) => d === lo || d.pts - lo.pts >= 3))
        angles.push(['finish', 16, () => pick([`[sympathetic] ${who} ran out of steam: ${lo.pts} on the last day, the worst of the week.`, `[wincing] ${who} limped home with ${lo.pts} on ${lo.where}, the low point of the trip.`, `[sympathetic] The last day was not kind to ${who}: ${lo.pts}, the worst round of the week.`])])
      if (lo === ds[0] && ds.slice(1).every((d) => d.pts - lo.pts >= 3))
        angles.push(['start', 14, () => pick([`[wry] ${who} needed a day to get going: ${lo.pts} on ${lo.where}, and never that bad again.`, `[chuckles] ${who} gave the field a head start: ${lo.pts} on ${lo.where} to open, and much better after that.`, `[energetic] Take away ${lo.where}, where ${who} made ${lo.pts}, and it's a different week.`])])
      if (hi.pts - lo.pts <= 3)
        angles.push(['steady', 12, () =>
          hi.pts === lo.pts
            ? `[impressed] ${who}'s week: ${hi.pts} every single day. [chuckles] A metronome.`
            : pick([`[impressed] ${who} was the same golfer every day: between ${lo.pts} and ${hi.pts} all week.`, `[upbeat] No big highs, no big lows for ${who}. Somewhere between ${lo.pts} and ${hi.pts} every round.`, `[impressed] ${who}, a model of consistency: never worse than ${lo.pts}, never better than ${hi.pts}.`])])
      if (hi.pts > lo.pts)
        angles.push(['range', 8, () =>
          pick([
            `[excited] ${who}'s week: a high of ${hi.pts} on ${hi.where}, a low of ${lo.pts} on ${lo.where}.`,
            `[wry] ${who} peaked on ${hi.where} with ${hi.pts} and bottomed out on ${lo.where} with ${lo.pts}.`,
            `[energetic] For ${who}, the best day was ${hi.where}, ${hi.pts} points. [wry] The one to forget was ${lo.where}, ${lo.pts}.`,
            `[upbeat] ${who} had a good day on ${hi.where}, ${hi.pts} points. [wry] And the other kind on ${lo.where}, ${lo.pts}.`,
            `[chuckles] ${who} would like to be remembered for ${hi.where}, ${hi.pts} points, and not for ${lo.where}, ${lo.pts}.`,
            `[excited] ${who} made ${hi.pts} on ${hi.where}. [dry] And ${lo.pts} on ${lo.where}. Both count.`,
            `[energetic] ${who} went from ${hi.pts} on ${hi.where} all the way down to ${lo.pts} on ${lo.where}.`,
          ])])
      const angle = angles.sort((x, y) => y[1] - x[1]).find(([kind]) => !usedAngles.has(kind))
      if (!angle) return
      usedAngles.add(angle[0])
      out.push(angle[2]())
    })
  }
  // Blooper of the week: the worst single hole, else whoever took the most zeros.
  if (worst) {
    const x = worst
    out.push(pick([`[laughs] Blooper of the week: ${x.who}, ${an(x.gross)} ${x.gross} on the par-${x.par} ${ordinalOf(x.hole)} at ${x.where}. [teasing] It will not be forgotten. It will not be allowed to be.`, `[teasing] And the hole nobody will let ${x.who} forget: ${an(x.gross)} ${x.gross} on the ${ordinalOf(x.hole)} at ${x.where}.`, `[wincing] Lowlight of the trip: the par-${x.par} ${ordinalOf(x.hole)} at ${x.where}, where ${x.who} made ${an(x.gross)} ${x.gross}.`, `[wry] The hole of the week, for the wrong reasons: ${x.who}'s ${x.gross} on the ${ordinalOf(x.hole)} at ${x.where}.`, `[dry] One number will follow ${x.who} home: ${x.gross}, on the par-${x.par} ${ordinalOf(x.hole)} at ${x.where}.`]))
  } else {
    const zs = [...zeros.entries()].sort((x, y) => y[1] - x[1])
    if (zs.length > 0 && zs[0][1] >= 5 && (zs.length === 1 || zs[0][1] > zs[1][1]))
      out.push(pick([`[chuckles] Blooper of the week goes to ${short(zs[0][0])}: ${zs[0][1]} zeros over ${totalHoles} holes. Most in the field.`, `[laughs] The zero king of the trip: ${short(zs[0][0])}, with ${zs[0][1]}. Somebody had to be.`, `[wry] ${short(zs[0][0])} led the field in one category: zeros. ${zs[0][1]} of them.`, `[dry] Most zeros of the trip: ${short(zs[0][0])}, ${zs[0][1]}. A title nobody wanted.`, `[chuckles] ${zs[0][1]} zeros for ${short(zs[0][0])} this week. The scorecard had some quiet moments.`]))
  }
  // The closest-to-the-pin king of the week, paid at the nineteenth hole.
  const ctp = new Map<string, number>()
  for (const r of c.db.ctp_results) if (r.player_id) ctp.set(r.player_id, (ctp.get(r.player_id) ?? 0) + 1)
  const ctpTop = [...ctp.entries()].sort((a, b) => b[1] - a[1])
  if (ctpTop.length > 0 && (ctpTop.length === 1 || ctpTop[0][1] > ctpTop[1][1])) {
    const [id, k] = ctpTop[0]
    const isLast = rows[rows.length - 1].playerId === id
    out.push(
      isLast
        ? `[excited] And ${fullName(id)}! Last on the card, but with ${plural(k, 'closest to the pin', 'closest to the pins')}, the closest to the pin king of Streamsong.`
        : `[upbeat] ${fullName(id)} is the closest to the pin king of Streamsong, with ${plural(k, 'closest to the pin', 'closest to the pins')}.`,
    )
  }

  out.push(pick(['[chuckles] And the shits. We\'ll just say it was a big week for the shits.', '[laughs] As for the shits, a week none of us will forget.']))

  // The new trophy (Kyle 2026-12-14): presented by name, then Kyle has some fun with it.
  out.push(`[grand] And now, for the first time, the new Board of Directors Classic trophy. ${listOf(champs.map((r) => fullName(r.playerId)))}, come get it.`)
  out.push(...kyleFinal.trophy)
  out.push(`[warm] ${cap(plural(rounds.length, 'day'))}. ${cap(plural(rounds.length, 'course'))}. ${totalHoles} holes. [grand] Thank you, Streamsong.`)
  // The sign-off (Kyle 2026-12-15, "closing 3"): Kyle's catchphrase brings the opener full circle.
  out.push(...(kyleFinal.credit.length ? kyleFinal.credit : ['[grand] This has been the Board of Directors Classic, twenty twenty-seven.', '[laughs] Same time next year.']))
  return out
}

// ── The host ─────────────────────────────────────────────────────────────────
//
// Kyle in the booth (2026-12-06), in his own cloned voice: a guest analyst who turns up when you
// don't expect him, and whose willingness to talk depends on how he's playing. The play-by-play
// voice reads everything else. A line Kyle says starts with HOST; nothing else marks a speaker.
//
//   first tee      → walks in on his own introduction ("never finished better than third")
//   live calls     → now and then: his own lead change, a big swing, a blow-up, a lost lead,
//                    the championship math. Never two calls running, at most twice a round.
//   the turn       → maybe, on the report cards
//   round wraps    → always, briefly
//   the finale     → one last word, and the credit
//
// Leading: "How much time do we have?" Last: "No." Getting smoked: he has declined to rejoin
// the broadcast, which is the play-by-play voice alone, and still counts as an appearance.

export const HOST = '[Kyle] '
/** Marks that the listener has heard Kyle walk in on the opener; after that he gets a short version. */
export const HOST_REVEAL_KEY = 'host-reveal'
const k = (line: string) => HOST + line

/** Who says a line, and the words without the speaker mark. */
export function splitSpeaker(line: string): { host: boolean; text: string } {
  return line.startsWith(HOST) ? { host: true, text: line.slice(HOST.length) } : { host: false, text: line }
}

/** One exchange from a pool. Lines are split on " || ", and a line starting "K: " is Kyle's. */
function scene(pick: Pick, pool: string[]): string[] {
  return pick(pool)
    .split(' || ')
    .map((x, i) => (x.startsWith('K: ') ? k(i > 0 ? beat(x.slice(3)) : x.slice(3)) : x))
}

/** A beat before Kyle answers the announcer (Kyle 2026-12-08: the hand-offs measured 0.4 s,
 *  punchlines too). `[pause]` adds ~0.2 s; a line already carrying a pause, or opening with a
 *  laugh (the laugh is the gap), is left alone. Punchlines carry `[long pause]` (~1 s) by hand. */
function beat(line: string): string {
  return /^\[(long pause|pause|laughs|chuckles)\]/.test(line) ? line : `[pause] ${line}`
}

const HOST_LIVE_MAX = 2

function hostOf(c: Ctx): { id: string; first: string } | null {
  const p = c.db.players.find((x) => surname(x.name) === LORE.builder)
  return p ? { id: p.id, first: first(p.name) } : null
}

/** May the host come in on this live call: not two calls running, twice a round at most, and the dice. */
function hostMay(c: Ctx, chance: number): boolean {
  if (!hostOf(c) || c.mem.hostLast || c.mem.fired.some((x) => x.startsWith('host'))) return false
  const used = [...c.mem.spent].filter((x) => x.startsWith(`host:${c.roundNumber}:live`)).length
  return used < HOST_LIVE_MAX && c.rand() < chance
}
const hostFired = (c: Ctx, what: string) => c.mem.fired.push(`host:${c.roundNumber}:${what}`)

type Mood = 'leading' | 'smoked' | 'last' | 'normal'

/** How Kyle is playing: today's round once a hole is in, else the week. */
function hostMood(c: Ctx, h = c.complete): Mood {
  const me = hostOf(c)
  if (!me) return 'normal'
  const st = buildStandings(c.db).rows
  const w = st.find((r) => r.playerId === me.id)
  const weekBack = w ? st[0].total - w.total : 0
  const p = c.players.find((x) => x.id === me.id)
  if (p && h >= 1) {
    const b = board(c, h)
    const mine = pts(p, 1, h)
    if (b.spread > 0 && b.leaders.some((x) => x.id === me.id)) return 'leading'
    if ((h >= 6 && b.top - mine >= 8) || (c.roundNumber > 1 && weekBack >= 12)) return 'smoked'
    // Last only once it means something: six holes in and three back.
    if (h >= 6 && b.top - mine >= 3 && mine === b.rows[b.rows.length - 1].s) return 'last'
    return 'normal'
  }
  if (!w || st.length < 2 || st[0].total === 0) return 'normal'
  if (weekBack === 0 && st[1].total < w.total) return 'leading'
  if (weekBack >= 12) return 'smoked'
  if (w.total === st[st.length - 1].total) return 'last'
  return 'normal'
}

/** Asked in, Kyle answers according to how he's playing. `ask` is the question when he's in front. */
function moodScene(pick: Pick, mood: Mood, ask: string[]): string[] {
  if (mood === 'leading')
    return [
      pick(ask),
      k(beat(pick(['[excited] Yeah, how much time do we have?', '[cheerful] Happy to. Where would you like me to start?', '[laughs] I thought you would never ask.', '[gleeful] Oh, I have notes. Several pages of notes.', '[excited] Clear your schedule. This could take a while.']))),
    ]
  if (mood === 'last')
    return scene(pick, [
      "[upbeat] Let's bring Kyle back in for some analysis. || K: [flat] No. || [dry] Fair enough.",
      '[upbeat] Kyle, any thoughts? || K: [curt] Not at this time. || [dry] Understood.',
      "[upbeat] Kyle, care to weigh in? || K: [cheerful] I'm good. || [wry] We'll check back.",
      "[warm] Let's get a word from Kyle. || K: [curt] Pass. || [dry] Kyle passes.",
      '[hopeful] Kyle? || K: [flat] No. || [dry] Okay.',
    ])
  return [
    pick([
      "[mock serious] We've reached out to Kyle for comment. Kyle has declined our invitation to rejoin the broadcast.",
      '[dry] We did invite Kyle back into the booth. The booth is empty.',
      '[deadpan] Kyle was scheduled to join us here. Kyle is no longer scheduled to join us here.',
      "[wry] We had hoped to get Kyle's thoughts. Kyle's thoughts are not available.",
      '[deadpan] Quick note from the booth. Kyle has stepped away, and would like us to stop saying Kyle.',
    ]),
  ]
}

/** The trip's first tee: Kyle walks in on the announcer's introduction. The full exchange is heard once. */
function hostReveal(c: Ctx, pick: Pick, builder: string, daypart: string): string[] {
  const heard = c.mem.spent.has(HOST_REVEAL_KEY)
  c.mem.fired.push(HOST_REVEAL_KEY)
  if (heard)
    return scene(pick, [
      `[teasing] And ${builder}, who has never finished better than third. || K: [laughs] We covered this. || [warm] Joining us again in the booth, Kyle. || K: [deadpan] Host and color commentator.`,
      `[teasing] And ${builder}, still looking for a first title. || K: [laughs] Okay, moving on. || [warm] Kyle, back in the booth. || K: [proud] Host and color commentator. As decided by the host.`,
    ])
  return [
    k("[laughs] Alright, I don't know that we needed to include that."),
    `[warm] Well, good ${daypart}, Kyle.`,
    k('[pause] [cheerful] Hey, how are you?'),
    `[wry] Joining us in the booth this week, somewhat unexpectedly, is ${builder} himself.`,
    k('[pause] [cheerful] Yeah, happy to be here. [dry] I was standing right here the whole time.'),
    "[curious] And what's your role this week, Kyle?",
    k('[pause] [proud] Host and color commentator.'),
    '[skeptical] Who decided that?',
    k('[pause] [excited] Hi, [pause] Kyle Siegel. [pause] Nice to meet you.'),
  ]
}

/** A live call: at most one moment for Kyle, the most pressing that the dice allow. */
function hostLive(c: Ctx, pick: Pick, holes: number[], swing: string | null, lostLead: boolean, lastRound: boolean, left: number): { lines: string[]; tookSwing: boolean } {
  const none = { lines: [], tookSwing: false }
  const me = hostOf(c)
  if (!me) return none
  const mood = hostMood(c)
  const go = (what: string, lines: string[], tookSwing = false) => {
    hostFired(c, `live:${what}:${c.complete}`)
    return { lines, tookSwing }
  }
  // His own blow-up: no comment.
  const ownBlowUp = holes.find((h) => blowUps(c, h).some((x) => x.p.id === me.id))
  if (ownBlowUp && hostMay(c, 1))
    return go('no-comment', [
      pick([
        `[deadpan] We've asked Kyle for a word on the ${ordinalOf(ownBlowUp)}. Kyle has no comment.`,
        `[dry] Kyle has asked that we move on from the ${ordinalOf(ownBlowUp)}. We are moving on.`,
        `[wry] We'd go to Kyle on the ${ordinalOf(ownBlowUp)}, but Kyle has left the booth.`,
      ]),
    ])
  // His own lead change, either way.
  for (const h of holes) {
    if (h < 2) continue
    const before = board(c, h - 1)
    const after = board(c, h)
    const soleBefore = before.leaders.length === 1 && before.leaders[0].id === me.id
    const soleAfter = after.leaders.length === 1 && after.leaders[0].id === me.id
    // As things stand now, not as they stood on a hole he has since given back (or got back).
    const nowMine = (() => {
      const b = board(c, c.complete)
      return b.leaders.length === 1 && b.leaders[0].id === me.id
    })()
    if (soleAfter && !soleBefore && nowMine && hostMay(c, 1)) return go('lead', moodScene(pick, 'leading', ['[upbeat] Kyle, any thoughts?', "[curious] Kyle, you're out in front. Anything to add?", "[curious] Kyle, you're leading. Your analysis?", "[upbeat] Kyle, let's hear it."]))
    if (soleBefore && !soleAfter && !nowMine && hostMay(c, 1))
      return go(
        'lost',
        scene(pick, [
          "[teasing] Kyle, you were leading a minute ago. || K: [annoyed] I'm aware.",
          '[teasing] Kyle, about that lead. || K: [laughs] I know where the lead is. I can see it from here.',
          "[teasing] Kyle, thoughts on giving up the lead? || K: [playful] I didn't give it up. I lent it out. || [dry] Noted.",
          "[curious] Kyle, anything on the lead change? || K: [confident] Temporary. Very temporary. || [skeptical] We'll see.",
        ]),
      )
  }
  // Last on the final day, three to play, and in it for the championship.
  if (lastRound && left <= 3 && hostMay(c, 0.6)) {
    const st = buildStandings(c.db).rows
    const i = st.findIndex((r) => r.playerId === me.id)
    // Second place alone doesn't put him in it: about two points a hole is a real chance.
    if (i === 0 || (i === 1 && st[0].total - st[1].total <= Math.max(2, 2 * left)))
      return go(
        'title',
        i === 0 && st[1].total < st[0].total
          ? moodScene(pick, 'leading', ['[serious] Kyle, you could win this thing. Thoughts?', '[tense] Kyle, the championship is right there. Anything to say?'])
          : scene(pick, [
              "[serious] Kyle, you're right in this. || K: [nervous] I can do the math. I'd rather not say it out loud.",
              "[excited] Kyle, you're in the hunt for the championship. || K: [laughs] Please don't call it a hunt.",
              '[curious] Kyle, how are you feeling? || K: [nervous] Ask me in three holes.',
            ]),
      )
  }
  // The broadcast called a lead that's gone.
  if (lostLead && hostMay(c, 0.5))
    return go(
      'callback',
      scene(pick, [
        "K: [smug] Weren't you the one who called that lead? || [defensive] I called the lead. I didn't call the finish.",
        "K: [smug] Just so we're clear, that lead was your call, not mine. || [dry] So noted.",
        'K: [smug] I would have said that lead was soft. || [skeptical] You did not say that. || K: [long pause] [deadpan] I thought it loudly.',
      ]),
    )
  // A big swing: his analysis, unsolicited.
  if (swing && (mood === 'normal' || mood === 'leading') && hostMay(c, 0.5))
    return go('swing', [k(pick(['[excited] Can I jump in here? ', '[excited] Ooh, quick thing. ', '[eager] If I could. ', '[eager] Okay, let me just say this. ', '']) + swing)], true)
  // Somebody else's blow-up.
  const other = holes.find((h) => blowUps(c, h).some((x) => x.p.id !== me.id))
  const victim = other ? blowUps(c, other).find((x) => x.p.id !== me.id) : undefined
  const vPar = other ? (c.holes.find((x) => x.holeNumber === other)?.par ?? 4) : 4
  if (other && victim && mood !== 'smoked' && hostMay(c, 0.4))
    return go(
      'roast',
      scene(pick, [
        "K: [wincing] Let's not put a number on that. || [dry] I just did.",
        'K: [mock serious] Can we agree to never show that again? || [curt] Request denied.',
        "K: [laughs] I've seen worse. || [skeptical] Where? || K: [chuckles] Give me a minute.",
        "K: [laughs] And that's why we play net. || [dry] That's not why we play net.",
        `K: [laughs] ${victim.p.first}, ${an(victim.gross)} ${victim.gross} on a par ${vPar}. Friendly reminder, the hole is the little one with the flag in it.`,
        `K: [teasing] Somebody get ${victim.p.first} a hug. Not me. Somebody.`,
        `K: [laughs] ${cap(an(victim.gross))} ${victim.gross} for ${victim.p.first}. I'd like that on the big screen, please.`,
      ]),
    )
  // The day's leader (not Kyle) takes a zero: Kyle enjoys it.
  const slip = holes
    .map((h) => ({ h, lead: h > 1 ? board(c, h - 1).leaders : [] }))
    .find((x) => x.lead.length === 1 && x.lead[0].id !== me.id && x.lead[0].holes.get(x.h)?.completed && (x.lead[0].holes.get(x.h)?.points ?? 1) === 0)
  if (slip && mood !== 'smoked' && hostMay(c, 0.35)) {
    const L = slip.lead[0].first
    return go(
      'slip',
      scene(pick, [
        `K: [laughs] ${L} with a zero. I'm just going to let that sit for a second.`,
        `K: [teasing] ${L}, the leader, with a zero. Pressure's a privilege, ${L}.`,
        `K: [gleeful] Oh no. ${L}. Anyway.`,
        `[dry] Kyle, a zero for the leader. || K: [laughs] I didn't say anything. || [skeptical] You're smiling. || K: [smug] That's just my face.`,
      ]),
    )
  }
  // A bad day, now and then, whether or not anything happened.
  if ((mood === 'last' || mood === 'smoked') && hostMay(c, 0.3)) return go('mood', moodScene(pick, mood, []))
  return none
}

/** The turn: Kyle on the report cards, sometimes. */
/** Nine-hole report cards, graded against net par (18 points for nine; scaled when a nine was cut
 *  short). Kyle reads them whenever he's in the booth, front nine and back, and gets asked about his
 *  own grade. When he's been smoked out of the booth, the play-by-play reads them and notes it. */
/** A grade is against the group, not net par (Kyle 2026-12-11): points on the nine minus the
 *  group's average on it. 4+ better A · 2+ better B · within 2 C · 2+ worse D · 4+ worse F.
 *  A tight nine is all C's; a windy day doesn't fail anybody. */
const GRADE = (d: number) => (d >= 4 ? 'A' : d >= 2 ? 'B' : d > -2 ? 'C' : d > -4 ? 'D' : 'F')
const article = (g: string) => (g === 'A' || g === 'F' ? `an ${g}` : `a ${g}`)

/** Why a grade was given, off that nine's card: good news for an A or B, bad news for a D or F,
 *  a bit of both for a C. Kyle grades himself on his best moment, whatever the grade says
 *  (Kyle 2026-12-09: "a reason why I gave a grade"). */
function gradeReason(p: Pl, from: number, to: number, g: string, mine: boolean): string {
  const cells = Array.from({ length: to - from + 1 }, (_, i) => ({ h: from + i, r: p.holes.get(from + i) })).filter((x) => x.r?.completed)
  const zeros = cells.filter((x) => (x.r!.points ?? 0) === 0)
  const birdies = cells.filter((x) => (x.r!.points ?? 0) >= 3)
  const gross = cells.filter((x) => !x.r!.pickedUp && x.r!.grossStrokes !== null && x.r!.par !== null)
  const best = gross.map((x) => ({ h: x.h, under: x.r!.par! - x.r!.grossStrokes!, one: x.r!.grossStrokes === 1 })).filter((x) => x.under >= 1).sort((a, b) => b.under - a.under)[0]
  const worst = gross.map((x) => ({ h: x.h, gross: x.r!.grossStrokes!, over: x.r!.grossStrokes! - x.r!.par! })).filter((x) => x.over >= 3).sort((a, b) => b.over - a.over)[0]
  const pickup = cells.find((x) => x.r!.pickedUp)
  const shot = best ? `${best.one ? 'A hole in one' : best.under >= 3 ? 'A true albatross' : best.under === 2 ? 'A true eagle' : 'A true birdie'} on the ${ordinalOf(best.h)}` : null
  const good = shot ?? (birdies.length >= 2 ? `${cap(words(birdies.length))} net birdies` : birdies.length === 1 ? `A net birdie on the ${ordinalOf(birdies[0].h)}` : zeros.length === 0 ? 'Not a single zero' : null)
  const bad = worst ? `${cap(an(worst.gross))} ${worst.gross} on the ${ordinalOf(worst.h)}` : pickup ? `Picked up on the ${ordinalOf(pickup.h)}` : zeros.length >= 2 ? `${cap(words(zeros.length))} zeros` : zeros.length === 1 ? `A zero on the ${ordinalOf(zeros[0].h)}` : null
  if (mine) {
    if (g === 'A' || g === 'B') return `${good ?? 'Steady all nine'}. Obviously.`
    return good ? `But ${good.charAt(0).toLowerCase() + good.slice(1)}, so really ${g === 'C' ? 'a B' : 'a C'}.` : 'Moving on.'
  }
  if (g === 'A' || g === 'B') return `${good ?? 'Steady all nine'}.`
  if (g === 'C') return good && bad ? `${good}, but ${bad.charAt(0).toLowerCase() + bad.slice(1)}.` : `${good ?? bad ?? 'Pars, mostly'}.`
  return `${bad ?? 'Nothing went in'}.`
}

function reportCards(c: Ctx, pick: Pick, rows: { p: Pl; s: number }[], holes: number, nine: 'front' | 'back'): string[] {
  const scaled = (s: number) => (s * 9) / holes
  const avg = rows.reduce((t, r) => t + scaled(r.s), 0) / Math.max(1, rows.length)
  const grades = rows.map((r) => ({ p: r.p, g: GRADE(scaled(r.s) - avg), d: Math.round(scaled(r.s) - avg) }))
  // Players on the same grade are read together (Kyle 2026-12-11): "Kyle, Jon and Chris get B's."
  const groups: (typeof grades)[] = []
  for (const x of grades) {
    const last = groups[groups.length - 1]
    if (last && last[0].g === x.g) last.push(x)
    else groups.push([x])
  }
  const head = (grp: typeof grades, i: number) =>
    grp.length === 1
      ? i === 0 ? `${grp[0].p.first} gets ${article(grp[0].g)}` : `${grp[0].p.first}, ${article(grp[0].g)}`
      : i === 0 ? `${listOf(grp.map((x) => x.p.first))} get ${grp[0].g}'s` : `${listOf(grp.map((x) => x.p.first))}, ${grp[0].g}'s`
  const cards = groups.map(head).join('. ')
  const front = nine === 'front'
  const title = pick(
    front
      ? ['[mock serious] Halftime report cards.', '[deadpan] Front nine grades.', '[mock serious] The halftime report card.', '[dry] Grades for the front nine.', '[playful] Time for report cards.', '[mock serious] Midterm grades are in.', '[deadpan] The front nine, graded.']
      : ['[mock serious] Back nine report cards.', '[deadpan] Final grades for the back nine.', '[dry] The back nine, graded.', '[mock serious] Report cards for the back side.', '[deadpan] Back nine grades are in.', '[mock serious] Finals week. Back nine grades.'],
  )
  const tail = pick([
    ' [chuckles] Parents will be notified.',
    ' [mock serious] See me after class.',
    ' [wry] The curve was generous.',
    ' [dry] No extra credit available.',
    ' [mock serious] Grades are final. Appeals go to the nineteenth hole.',
    front ? ' [teasing] Summer school starts on the 10th.' : " [mock serious] Summer school is cancelled. It's too late for summer school.",
    ' [laughs] Some of you are grounded.',
    " [sighs] The teacher's not mad. Just disappointed.",
    '',
  ])

  // Everybody on the same grade: no roll call, a joke (Kyle 2026-12-11, "if we all get a C why
  // name everyone"). Graded against the group's average, the only grade all of them can share is a C.
  const same = grades.length > 1 && grades.every((x) => x.g === grades[0].g)
  const n = words(grades.length)
  const allSame = pick([
    `[deadpan] Everybody gets a C. I'm not reading ${n} of them.`,
    `[mock serious] C. C. C.${grades.length > 3 ? ' And C.' : ''} Thank you for coming.`,
    `[dry] All ${n} of you got a C. It's like grading the same guy ${n} times.`,
    `[deadpan] C's across the board. Nobody stood out, good or bad.`,
    `[playful] One grade for the whole class. C. Bring it in, everybody.`,
    `[dry] It's all C's. The most average nine in tournament history.`,
  ])

  const me = hostOf(c)
  const mine = me ? grades.find((x) => x.p.id === me.id) : undefined
  // Smoked means what it means in the wrap: last on the day so far and 8+ back. Merely trailing
  // the leader doesn't keep him from reading the grades.
  const sofar = board(c, front ? 9 : c.n)
  const myDay = me ? (sofar.rows.find((r) => r.p.id === me.id)?.s ?? 0) : 0
  const mood = me && mine && sofar.top - myDay >= 8 && myDay === sofar.rows[sofar.rows.length - 1].s ? 'smoked' : 'normal'
  if (!me || !mine || mood === 'smoked') {
    const out = [
      same
        ? `${title} ${pick(["[deadpan] It's a C for everybody. We'll leave it there.", "[dry] All C's. Honestly, nothing to report.", '[mock serious] The whole class gets a C. Nobody needs a note home.'])}`
        : `${title} ${cards}.${tail}`,
    ]
    if (me && mine)
      out.push(
        pick([
          "[deadpan] Kyle normally hands these out. Kyle isn't taking questions right now.",
          '[dry] We had Kyle lined up to read the grades. Kyle has left the classroom.',
          "[wry] Kyle was supposed to do this part. Kyle's seat is empty.",
        ]),
      )
    return out
  }
  hostFired(c, front ? 'turn' : 'back-nine')
  if (same)
    return [
      pick(front ? ["[upbeat] Kyle, you've got the report cards.", "[upbeat] Kyle has the halftime grades. Kyle?"] : ["[upbeat] Kyle, you've got the back nine grades.", '[upbeat] Back nine grades. Kyle?']),
      k(allSame),
      ...scene(pick, [
        '[teasing] Including yourself? || K: [pause] [smug] Especially myself.',
        "[skeptical] That's it? || K: [deadpan] That's the report.",
        "[dry] Very fair of you. || K: [pause] [proud] I'm a fair man.",
        '[laughs] Riveting stuff, Kyle.',
      ]),
    ]
  const g = mine.g
  const intro = pick(
    front
      ? ["[upbeat] Kyle, you've got the report cards.", '[warm] Front nine report cards. Kyle, take it away.', "[upbeat] Kyle has the halftime grades. Kyle?", '[warm] Over to Kyle for the halftime report cards.']
      : ["[upbeat] Kyle, you've got the back nine grades.", '[warm] Kyle, the back nine report cards, please.', '[upbeat] Back nine grades. Kyle?', '[warm] Over to Kyle for the final grades.'],
  )
  // Shots at whoever graded worse than Kyle, about the grade and nothing else (appended, so a pool's
  // first take never changes). Kyle at the top of the class thanks the bottom of it.
  const ORDER = 'ABCDF'
  const worse = grades.filter((x) => x.p.id !== me.id && ORDER.indexOf(x.g) > ORDER.indexOf(g)).pop()
  const top = grades.every((x) => x.p.id === me.id || ORDER.indexOf(x.g) >= ORDER.indexOf(g))
  const W = worse?.p.first
  const shots = !worse
    ? []
    : [
        `[teasing] And ${article(g)} for Kyle. || K: [laughs] Better than ${W}. || [dry] That's your defense? || K: [long pause] [smug] That's the whole defense.`,
        `[teasing] Kyle, ${article(g)}. || K: [playful] Sure, but can we talk about ${W}'s ${worse.g}?`,
        `K: [teasing] ${W}, ${article(worse.g)}. ${W}, see me after class.`,
        `K: [laughs] And I'd just like to point out, ${W} got ${article(worse.g)}. I'll say it again. ${cap(article(worse.g))}.`,
        ...(top ? [`K: [smug] Top of the class. I'd like to thank ${W} for making that easy.`] : []),
      ]
  const own =
    g === 'A' || g === 'B'
      ? scene(pick, [
          `[teasing] And you gave yourself ${article(g)}. || K: [defensive] I graded everyone fairly.`,
          `[skeptical] ${cap(article(g))} for Kyle. Interesting. || K: [laughs] Don't look at me. The numbers are the numbers.`,
          `[teasing] You gave yourself ${article(g)}, Kyle. || K: [smug] I studied.`,
          `[upbeat] Kyle, ${article(g)} for yourself. || K: [excited] Could I get a copy for the fridge?`,
          ...shots,
        ])
      : g === 'C'
        ? scene(pick, [
            '[teasing] And a C for yourself. || K: [defensive] Grading on a curve. || [skeptical] There is no curve. || K: [long pause] [smug] There is now.',
            '[teasing] A C for Kyle. || K: [proud] Average is a choice. I chose it.',
            `[teasing] Kyle, a C. || K: [playful] Let's call it "satisfactory."`,
            ...shots,
          ])
        : scene(pick, [
            `[teasing] And ${article(g)} for Kyle. || K: [defensive] Grades are a construct.`,
            `[teasing] Kyle, you gave yourself ${article(g)}. || K: [defensive] I'd like to appeal. || [chuckles] Appeals are at the nineteenth hole.`,
            `[teasing] ${cap(article(g))}, Kyle. || K: [curt] Next card. || [amused] That was the last card. || K: [long pause] [flat] Then we're done here.`,
            `[sympathetic] Kyle, ${article(g)}. || K: [mumbles] I'm not reading that one again.`,
            ...shots,
          ])
  // The intro names the nine, so Kyle goes straight to the grades.
  // Not a pick: a tag alone has an empty template signature, which the memory can't tell apart.
  // How far from the group, said only at the ends of the scale (an A or an F, not his own).
  const margin = (x: { p: Pl; g: string; d: number }) =>
    x.p.id === me.id || Math.abs(x.d) < 4 || (x.g !== 'A' && x.g !== 'F') ? '' : `${cap(words(Math.abs(x.d)))} ${x.d > 0 ? 'better' : 'worse'} than the group. `
  // At the end of the round each grade comes with Kyle's reason for it.
  // A shared grade gives the grade once, then each reason by name ("Jon, a true eagle on the 18th.").
  const lower = (t: string) => t.replace(/^But /, '').replace(/^./, (ch) => ch.toLowerCase())
  const reason = (x: (typeof grades)[number]) => gradeReason(x.p, 10, c.n, x.g, x.p.id === me.id)
  const read = front
    ? `${cards}.`
    : groups
        .map((grp, i) =>
          grp.length === 1 ? `${head(grp, i)}. ${margin(grp[0])}${reason(grp[0])}` : `${head(grp, i)}. ${grp.map((x) => `${x.p.first}, ${lower(reason(x))}`).join(' ')}`,
        )
        .join(' ')
  return [intro, k(`${front ? '[mock serious]' : '[playful]'} ${read}`), ...(tail ? [tail.trim()] : []), ...own]
}

/** The first tee of rounds 2 to 4: Kyle on where he stands for the week, before a shot is hit
 *  (Kyle 2026-12-09). One exchange; well out of it, the booth notes he'd rather not discuss it. */
function hostPreview(c: Ctx, pick: Pick, lastDay: boolean): string[] {
  const me = hostOf(c)
  const p = me && c.players.find((x) => x.id === me.id)
  if (!me || !p || c.roundNumber < 2) return []
  const st = buildStandings(c.db).rows
  const mine = st.find((r) => r.playerId === me.id)
  if (!mine || st.length < 2) return []
  hostFired(c, 'preview')
  const nameOf = (id: string) => first(c.db.players.find((x) => x.id === id)?.name ?? '')
  const top = st[0].total
  const gap = top - mine.total
  const leaders = st.filter((r) => r.total === top)
  const lead = nameOf(leaders.find((r) => r.playerId !== me.id)?.playerId ?? st[0].playerId)
  const lastRow = st[st.length - 1]
  const bottom = lastRow.playerId !== me.id && lastRow.total < mine.total ? nameOf(lastRow.playerId) : ''
  const day = lastDay
    ? ["K: [nervous] Last day. One shot at a time. That's what they say, right?"]
    : c.roundNumber === 3
      ? ['K: [excited] Moving day. And I intend to move.']
      : ['K: [laughs] Yesterday was just a warm-up.']
  const strokes = c.players.slice().sort((a, b) => b.strokes - a.strokes)
  const extra = [
    ...(p.strokes === 0 ? ["K: [smug] Playing off scratch today. As one does."] : []),
    ...(p.strokes > 0 && strokes[0].id === p.id ? [`K: [cheerful] I get ${plural(p.strokes, 'shot')} today. I'd like to thank the handicap system.`] : []),
    ...(bottom ? [`K: [teasing] Mostly I'm worried about ${bottom}. Not for me. For ${bottom}.`] : []),
  ]
  if (gap === 0 && leaders.length === 1)
    return scene(pick, [
      `[upbeat] Kyle, you lead the week. A word for the field? || K: [smug] Try to keep up.`,
      `[curious] Kyle, you're the leader. How does it feel? || K: [excited] Honestly? Fantastic. I'd recommend it.`,
      `[upbeat] Kyle leads the week. Kyle, anything for the guys chasing you? || K: [excited] Hi, [pause] Kyle Siegel. [pause] Nice to meet you.`,
      ...day.map((d) => `[curious] Kyle, you lead the week. Your thoughts? || ${d}`),
      ...extra.map((d) => `[curious] Kyle, you lead the week. Your thoughts? || ${d}`),
    ])
  if (gap === 0)
    return scene(pick, [
      `[curious] Kyle, a share of the lead. || K: [confident] I'm not a big sharer.`,
      ...day.map((d) => `[curious] Kyle, you're tied for the lead. Your thoughts? || ${d}`),
      ...extra.map((d) => `[curious] Kyle, you're tied for the lead. Your thoughts? || ${d}`),
    ])
  if (gap >= 12)
    return [
      pick([
        "[dry] We asked Kyle for a word before the round. Kyle has asked that we not bring up the standings.",
        "[wry] Kyle was going to join us for the preview. Kyle has decided to focus on the golf.",
        "[dry] Kyle is not doing interviews this morning.",
      ]),
    ]
  const ask = `[curious] Kyle, you're ${gap} back of ${lead}. What's the plan?`
  return scene(pick, [
    gap <= 5 ? `${ask} || K: [confident] ${cap(words(gap))} back with eighteen to play. I like where I am.` : `${ask} || K: [laughs] It's a long way. Well, a medium way.`,
    `${ask} || K: [teasing] ${lead}, enjoy the view. It won't last.`,
    ...(lastDay && gap > 5 ? [`${ask} || K: [nervous] I'm told it's mathematically possible.`] : []),
    ...day.map((d) => `${ask} || ${d}`),
    ...extra.map((d) => `${ask} || ${d}`),
  ])
}

/** Every round wrap: Kyle, asked about the round. */
function hostWrap(c: Ctx, pick: Pick, winners: Pl[]): string[] {
  const me = hostOf(c)
  const p = me && c.players.find((x) => x.id === me.id)
  if (!me || !p) return []
  hostFired(c, 'wrap')
  const fin = board(c, c.n)
  const mine = pts(p, 1, c.n)
  const won = winners.some((x) => x.id === me.id)
  const lowest = fin.rows[fin.rows.length - 1].s
  const mood: Mood = won ? 'leading' : fin.top - mine >= 8 && mine === lowest ? 'smoked' : mine === lowest && fin.spread > 0 ? 'last' : 'normal'
  if (mood !== 'normal') return moodScene(pick, mood, ['[curious] Kyle, your thoughts on the round?', '[upbeat] Kyle, you won the round. Anything to say?', '[curious] Kyle, your reaction?'])
  const W = listOf(winners.map((x) => x.first))
  const margin = fin.top - (fin.rows.find((r) => !winners.includes(r.p))?.s ?? fin.top)
  return scene(pick, [
    margin > 0 ? `[curious] Kyle, your thoughts on the round? || K: [chuckles] ${W} by ${margin}. Not much to analyze.` : `[curious] Kyle, your thoughts on the round? || K: [suspicious] ${W}, on a countback. [laughs] I'd like to see the countback.`,
    `[curious] Kyle, anything to add? || K: [laughs] Well played, ${W}. I was there. I saw it.`,
    `[curious] Kyle, your takeaway? || K: [determined] ${mine} points. I'll be better tomorrow. Book it. || [skeptical] We'll see.`,
    `[curious] Kyle, what did you see out there? || K: [laughs] Mostly ${W}'s back.`,
    // Shots at the guys he beat, and at a winner who barely did it. About today's card, nothing else.
    ...(() => {
      const below = fin.rows.filter((r) => r.s < mine)
      const L = below[below.length - 1]
      if (!L) return []
      return [
        `[curious] Kyle, your takeaway? || K: [smug] I'd just like to point out that I beat ${L.p.first} by ${mine - L.s}.`,
        `[curious] Kyle, anything to add? || K: [laughs] Somebody check on ${L.p.first}. ${L.s} points. || [chuckles] Somebody is checking on ${L.p.first}.`,
        `[curious] Kyle, your thoughts? || K: [teasing] Mainly that ${L.p.first} was out there too. Allegedly.`,
      ]
    })(),
    ...(margin > 0 && margin <= 3 ? [`[curious] Kyle, your thoughts on the round? || K: [teasing] ${W} by ${margin}. Enjoy it, ${W}. It won't last.`] : []),
  ])
}

/** The finale: Kyle's last word on the week, and the credit at the very end. */
function hostFinale(c: Ctx, pick: Pick, rows: ReturnType<typeof buildStandings>['rows']): { lines: string[]; credit: string[]; trophy: string[] } {
  const me = hostOf(c)
  const full = me ? c.db.players.find((x) => x.id === me.id)?.name : undefined
  const row = me ? rows.find((r) => r.playerId === me.id) : undefined
  if (!me || !row || !full) return { lines: [], credit: [], trophy: [] }
  hostFired(c, 'finale')
  const lastPlace = rows[rows.length - 1].position === row.position && rows[0].total > row.total
  const declined = lastPlace && rows[0].total - row.total >= 12
  // Whoever finished last (not Kyle), for a parting shot about the week's card.
  const bottom = rows[rows.length - 1]
  const bottomName = bottom && bottom.playerId !== me.id && bottom.total < row.total ? first(c.db.players.find((x) => x.id === bottom.playerId)?.name ?? '') : ''
  const lastShot = bottomName
    ? [
        `[curious] Kyle, a final word? || K: [smug] Only that I'd like the record to show I beat ${bottomName}. By ${row.total - bottom.total}.`,
        `[curious] Kyle, any last thoughts? || K: [teasing] ${bottomName}, same time next year. Maybe bring your A game.`,
      ]
    : []
  const lines =
    row.position === 1
      ? moodScene(pick, 'leading', ['[triumphant] Kyle, the champion. Thoughts?', '[excited] Kyle, you won the whole thing. Anything to say?'])
      : declined
        ? [pick(['[deadpan] We reached out to Kyle for a final word on the week. Kyle has declined.', '[dry] Kyle was going to close the show with us. The booth is empty.'])]
        : lastPlace
          ? moodScene(pick, 'last', [])
          : row.position === 2
            ? scene(pick, ["[upbeat] Kyle, second place. || K: [excited] Better than third. For the record, that's a career best.", '[curious] Kyle, a final word? || K: [excited] Second. Not third. Write that down.', ...lastShot])
            : row.position === 3
              ? scene(pick, ['[curious] Kyle, a final word? || K: [laughs] Third. Consistency is a skill.', "[teasing] Kyle, third again. || K: [laughs] I know where I finished. I always know where I finish. It's third.", ...lastShot])
              : scene(pick, ['[curious] Kyle, a final word? || K: [determined] Next year.'])
  // The sign-off (Kyle 2026-12-15, "closing 3"): the announcer starts the credit, Kyle cuts in with
  // the catchphrase from the opener (same delivery), and the booth gets the last laugh.
  const credit = declined
    ? [`[grand] This has been the Board of Directors Classic, twenty twenty-seven, presented by your host, ${full}, who has left the booth.`, '[laughs] Same time next year.']
    : [
        '[grand] This has been the Board of Directors Classic, twenty twenty-seven, presented by your host…',
        k(`[pause] [excited] Hi, [pause] ${full}. [pause] Nice to meet you.`),
        `[laughs] We've met, ${me.first}. All week.`,
        k('[laughs] Same time next year, then.'),
      ]
  // Kyle on the new trophy, after the announcer presents it: funny, never deadpan (Kyle 2026-12-14).
  const champNames = listOf(rows.filter((r) => r.position === 1).map((r) => first(c.db.players.find((x) => x.id === r.playerId)?.name ?? '')))
  const trophy = declined
    ? []
    : row.position === 1
      ? [k("[excited] I finally did it! [laughs] Never better than third? Say it again! Say it now!")]
      : [
          k(`[excited] ${champNames}! Congratulations! [laughs] Enjoy it. Don't get too attached.`),
          `[teasing] ${me.first}, you've hosted and called the action. You have not lifted a trophy.`,
          k('[laughs] Yet!'),
        ]
  return { lines, credit, trophy }
}

/** What a voice would trip on: names, the closest-to-the-pin shorthand, the en dash, double spaces. */
function forSpeech(s: string): string {
  return s
    .replace(/\bthe CTP\b/g, 'closest to the pin')
    .replace(/\bCTPs?\b/g, 'closest to the pin')
    .replace(/–/g, ' to ')
    // "one holes to settle it": a count of one reads singular, whatever the template assumed.
    .replace(/(^|[^-\w])(one|1) (hole|round|point|stroke|shot)s\b/g, '$1$2 $3')
    .replace(/\.\./g, '.')
    .replace(/\s+/g, ' ')
    .trim()
}

/** "the Red", "the Black", "the Blue", but just "Bone Valley". */
function courseRef(name: string): string {
  const short = courseShortName(name)
  return /^(Red|Black|Blue)$/.test(short) ? `the ${short}` : short
}

function cap(str: string): string {
  return str.charAt(0).toUpperCase() + str.slice(1)
}
