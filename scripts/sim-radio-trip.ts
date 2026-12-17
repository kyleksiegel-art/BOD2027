/**
 * Pretend-trip transcript for the radio call.
 *
 * Plays a made-up four-round trip on the REAL courses, players, tee times and purse (read
 * straight out of the seed migrations), hole by hole, and writes down every call the radio
 * would make along the way: the trip opener, each round's first-tee preview, a live call after
 * every hole, each round wrap, and the trip finale. The scores are invented; everything else
 * (handicaps, strokes, points, standings, money, the line picking and the phone's
 * don't-repeat memory) is the app's own code.
 *
 * Same seed → same trip → same transcript, so a change to radioCall.ts can be judged by
 * rerunning and comparing.
 *
 *   npm run radio:sim                       → docs/radio-sim-trip.txt (default seed)
 *   npm run radio:sim -- --seed 7           → a different trip
 *   npm run radio:sim -- --every 3          → a live call every 3rd hole instead of every hole
 *   npm run radio:sim -- --out some/file.txt
 *   npm run radio:sim -- --scan 200         → list seeds by how close the finish is, write nothing
 *
 * Not part of the app bundle.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { buildRadioCall, HOST, splitSpeaker } from '../src/lib/data/radioCall'
import { buildStandings, buildRoundDetail } from '../src/lib/data/compute'
import type { Db } from '../src/lib/data/compute'
import type {
  CourseRow, CtpResultRow, HoleRow, HoleYardageRow, PlayerRow, RoundPlayerRow, RoundRow, ScoreRow, SettingRow, TeeRow,
} from '../src/lib/data/types'
import { CALL_LOG_MAX, RECENT_MAX, radioMemory } from '../src/lib/data/callLog'
import type { LoggedCall } from '../src/lib/data/callLog'

// ── Arguments ────────────────────────────────────────────────────────────────
const args = process.argv.slice(2)
const arg = (name: string) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : undefined
}
const DEFAULT_SEED = 55
const SEED = Number(arg('seed') ?? DEFAULT_SEED)
const EVERY = Math.max(1, Number(arg('every') ?? 1))
const OUT = arg('out') ?? 'docs/radio-sim-trip.txt'
const SCAN = arg('scan') ? Number(arg('scan')) : 0
/** Tee everyone plays. The seeds don't say; Black is a fair guess for these handicaps. */
const TEE_NAME = arg('tee') ?? 'Black'
/** speak.ts reads at rate 1.02; a plain voice at that rate is about 2.6 words a second. */
const WORDS_PER_SECOND = 2.6

// ── Reference data, from the seed migrations ─────────────────────────────────
const MIG = resolve(process.cwd(), 'supabase/migrations')
const sql = (f: string) => readFileSync(resolve(MIG, f), 'utf8')
const CORE = sql('20260812100400_seed_core.sql')
const TEES = sql('20260812100500_seed_tees.sql')
const COMBO = sql('20260822090000_seed_combo_tees.sql')
const BONE = sql('20260909120000_seed_bone_valley_card.sql')
const BONE_RATINGS = sql('20261014120000_bone_valley_official_ratings.sql')
const num = (s: string) => (s === 'null' ? null : Number(s))
const all = (text: string, re: RegExp) => [...text.matchAll(re)]

function referenceDb(): Db {
  const players: PlayerRow[] = all(CORE, /\('(d0000000-[^']+)',\s*'([^']+)',\s*null,\s*([\d.]+),\s*(true|false),\s*'([^']+)',\s*null,\s*(\d+)\)/g)
    .map((m) => ({
      id: m[1], name: m[2], title: null, handicap_index: Number(m[3]), index_is_assigned: m[4] === 'true',
      index_updated_at: m[5], photo_url: null, sort_order: Number(m[6]),
    }))
  const courses: CourseRow[] = all(CORE, /\('(c0000000-[^']+)',\s*'(Streamsong [^']+|Bone Valley[^']*)'/g).map((m) => ({
    id: m[1], name: m[2], architect: '', year_opened: 0, description: '', data_is_placeholder: false,
  }))
  const holes = new Map<string, HoleRow>()
  for (const m of all(CORE, /\('(aaaa000\d-[^']+)',\s*'(c0000000-[^']+)',\s*(\d+),\s*(\d+|null),\s*(\d+|null)\)/g)) {
    holes.set(m[1], { id: m[1], course_id: m[2], hole_number: Number(m[3]), par: num(m[4]), stroke_index: num(m[5]) })
  }
  const bone = courses.find((c) => /Bone Valley/.test(c.name))!
  const boneBlock = BONE.slice(BONE.indexOf('update public.holes'), BONE.indexOf('as v(hole_number'))
  for (const m of all(boneBlock, /\((\d+),\s*(\d+),\s*(\d+)\)/g)) {
    const h = [...holes.values()].find((x) => x.course_id === bone.id && x.hole_number === Number(m[1]))!
    h.par = Number(m[2])
    h.stroke_index = Number(m[3])
  }
  const tees = new Map<string, TeeRow>()
  for (const text of [TEES, COMBO, BONE]) {
    for (const m of all(text, /\('(bbbb000\d-[^']+)',\s*'(c0000000-[^']+)',\s*'([^']+)',\s*([\d.]+|null),\s*(\d+|null),\s*(\d+),\s*(\d+|null)\)/g)) {
      tees.set(m[1], { id: m[1], course_id: m[2], name: m[3], rating: num(m[4]), slope: num(m[5]), par: Number(m[6]), total_yardage: num(m[7]) })
    }
  }
  for (const m of all(BONE_RATINGS, /set rating = ([\d.]+), slope = (\d+)\s+where id = '([^']+)'/g)) {
    const t = tees.get(m[3])
    if (t) Object.assign(t, { rating: Number(m[1]), slope: Number(m[2]) })
  }
  const yardages = new Map<string, HoleYardageRow>()
  for (const text of [TEES, COMBO, BONE]) {
    for (const m of all(text, /\('(aaaa000\d-[^']+)',\s*'(bbbb000\d-[^']+)',\s*(\d+|null)\)/g)) {
      yardages.set(`${m[1]}|${m[2]}`, { hole_id: m[1], tee_id: m[2], yardage: num(m[3]) })
    }
  }
  const rounds: RoundRow[] = all(CORE, /\('(e0000000-[^']+)',\s*(\d+),\s*'([\d-]+)',\s*'(c0000000-[^']+)',\s*'([^']+)',\s*'upcoming'\)/g).map((m) => ({
    id: m[1], round_number: Number(m[2]), date: m[3], course_id: m[4], tee_time: new Date(m[5].replace(/([+-]\d\d)$/, '$1:00')).toISOString(), status: 'upcoming', holes_counted: null, scores_epoch: 0,
  }))
  // The seed's purse is the old one; the live settings are $200 in, $350 / $150 / $75 a round (Kyle 2026-12-14).
  const PURSE = { buy_in_per_player_cents: 20000, champ_first_cents: 35000, champ_second_cents: 15000, round_winner_cents: 7500 }
  const settings: SettingRow[] = all(CORE, /\('(\w+)',\s*'(.+?)'::jsonb\)/g).map((m) => ({ key: m[1], value: m[1] === 'purse_amounts' ? PURSE : JSON.parse(m[2]) }))
  return {
    players, courses, tees: [...tees.values()], holes: [...holes.values()], hole_yardages: [...yardages.values()],
    rounds, round_players: [], scores: [], ctp_results: [], settings,
  }
}

// ── A seeded random source (mulberry32) ──────────────────────────────────────
function rng(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// ── The pretend golf ─────────────────────────────────────────────────────────
/**
 * Net score to par for one player on one hole. Net Stableford points = 2 − this (floored at 0).
 * Roughly what a mid-handicapper's net card looks like: mostly net par and bogey, a net birdie
 * every few holes, the odd disaster. `form` nudges a player's whole day up or down.
 */
function netToPar(r: () => number, form: number): number {
  const x = r() + form
  if (x < 0.015) return -2
  if (x < 0.15) return -1
  if (x < 0.52) return 0
  if (x < 0.82) return 1
  if (x < 0.95) return 2
  return 3 + Math.floor(r() * 2)
}

interface Played { gross: number | null; pickedUp: boolean }

function playHole(r: () => number, par: number, strokes: number, form: number): Played {
  const net = netToPar(r, form)
  let gross = par + strokes + net
  // A rare gross ace on a par 3 and a rare gross eagle on a par 5, whatever the strokes.
  if (par === 3 && r() < 0.004) gross = 1
  else if (par === 5 && r() < 0.01) gross = 3
  gross = Math.max(1, gross)
  // A zero-point hole is sometimes a pick-up rather than a holed-out double.
  if (gross - strokes - par >= 2 && r() < 0.35) return { gross: null, pickedUp: true }
  return { gross, pickedUp: false }
}

interface Trip { db: Db; calls: { label: string; context: string[]; lines: string[] }[] }

function simulate(seed: number, record: boolean): Trip {
  const r = rng(seed)
  const pickRand = rng(seed * 7919 + 1)
  const db = referenceDb()
  const calls: Trip['calls'] = []
  let recent: string[] = []
  let log: LoggedCall[] = [] // the phone's call log, newest first
  let clock = Date.UTC(2027, 1, 4, 18, 0, 0)

  const call = (todayET: string, context: string[]) => {
    const vm = buildRadioCall(db, todayET)
    if (!vm) return
    // The phone's own memory, built the way the app builds it: from the log of calls played.
    const at = new Date(clock).toISOString()
    const { lines, used, lead, spent } = vm.compose(pickRand, new Set(recent), radioMemory(log, vm.roundNumber, vm.through, clock))
    recent = [...used, ...recent].slice(0, RECENT_MAX)
    log = [{ at, label: vm.label, lines, round: vm.roundNumber, through: vm.through, lead, spent }, ...log].slice(0, CALL_LOG_MAX)
    if (record) calls.push({ label: vm.label, context, lines })
  }

  const rounds = [...db.rounds].sort((a, b) => a.round_number - b.round_number)
  for (const round of rounds) {
    const tee = db.tees.find((t) => t.course_id === round.course_id && t.name === TEE_NAME)!
    for (const p of db.players) {
      // The server's own snapshot isn't what the client scores off (it reads the live index),
      // but buildRoundDetail wants a row per player to know who is playing and off which tee.
      db.round_players.push({
        round_id: round.id, player_id: p.id, tee_id: tee.id, index_used: p.handicap_index, allowance_used: 1, cap_used: 18,
        course_handicap: 0, playing_handicap: 0, cap_applied: false, strokes_received: 0, manual_override: null, status: 'playing',
      } as RoundPlayerRow)
    }
    const detail0 = buildRoundDetail(round.round_number, db)!
    const strokesOn = new Map<string, Map<number, number>>()
    for (const p of detail0.players) {
      strokesOn.set(p.playerId, new Map(p.holeResults.map((h) => [h.holeNumber, h.strokesReceived ?? 0])))
    }
    const course = db.courses.find((c) => c.id === round.course_id)!
    clock = Math.max(clock, Date.parse(`${round.date}T14:00:00Z`)) // each round on its own day
    const forms = new Map(db.players.map((p) => [p.id, (r() - 0.5) * 0.16]))

    call(round.date, [`${course.name}, ${round.date}. Before the first tee shot.`])
    round.status = 'in_progress'

    const holes = db.holes.filter((h) => h.course_id === round.course_id).sort((a, b) => a.hole_number - b.hole_number)
    for (const hole of holes) {
      const par = hole.par!
      const results: string[] = []
      const parOrBetter: string[] = []
      for (const p of db.players) {
        const strokes = strokesOn.get(p.id)?.get(hole.hole_number) ?? 0
        const played = playHole(r, par, strokes, forms.get(p.id)!)
        clock += 60_000
        const stamp = new Date(clock).toISOString()
        db.scores.push({
          id: `${round.id}-${p.id}-${hole.hole_number}`, round_id: round.id, player_id: p.id, hole_number: hole.hole_number,
          gross_strokes: played.gross, picked_up: played.pickedUp,
          client_updated_at_raw: stamp, client_updated_at_effective: stamp, client_id: 'sim',
        } as ScoreRow)
        if (played.gross !== null && played.gross <= par) parOrBetter.push(p.id)
        const first = p.name.split(' ')[0]
        results.push(played.pickedUp ? `${first} picked up` : `${first} ${played.gross}${strokes ? ` (${strokes} shot${strokes > 1 ? 's' : ''})` : ''}`)
      }
      let ctpNote = ''
      if (par === 3) {
        const winner = parOrBetter.length > 0 ? parOrBetter[Math.floor(r() * parOrBetter.length)] : null
        db.ctp_results.push({
          id: `${round.id}-ctp-${hole.hole_number}`, round_id: round.id, hole_number: hole.hole_number, player_id: winner, distance_feet: null,
          client_updated_at_raw: new Date(clock).toISOString(), client_updated_at_effective: new Date(clock).toISOString(), client_id: 'sim',
        } as CtpResultRow)
        if (winner) ctpNote = ` · CTP ${db.players.find((p) => p.id === winner)!.name.split(' ')[0]}`
      }
      const last = hole.hole_number === holes.length
      // On the last round the finale waits for Finalize below, so it plays once, not twice.
      const lastRound = round.round_number === rounds.length
      if ((last && !lastRound) || (!last && hole.hole_number % EVERY === 0)) {
        call(round.date, [`Hole ${hole.hole_number} (par ${par}): ${results.join(', ')}${ctpNote}`, `Today: ${roundBoard(db, round.round_number)}`, `Week: ${weekBoard(db)}`])
      }
    }
    // The wrap above played on "all scores in"; now the admin finalizes.
    round.status = 'final'
    if (round.round_number === rounds.length) {
      call(round.date, [`Hole ${holes.length} in, round finalized.`, `Today: ${roundBoard(db, round.round_number)}`, `Week: ${weekBoard(db)}`])
    }
  }
  return { db, calls }
}

function roundBoard(db: Db, n: number): string {
  const d = buildRoundDetail(n, db)!
  return [...d.players]
    .filter((p) => p.status === 'playing')
    .sort((a, b) => b.totalPoints - a.totalPoints)
    .map((p) => `${p.name.split(' ')[0]} ${p.totalPoints}`)
    .join(', ')
}

function weekBoard(db: Db): string {
  return buildStandings(db).rows.map((r) => `${r.position}. ${r.name.split(' ')[0]} ${r.total}`).join(', ')
}

// ── Output ───────────────────────────────────────────────────────────────────
if (SCAN > 0) {
  const rows: { seed: number; margin: number; board: string }[] = []
  for (let s = 1; s <= SCAN; s++) {
    const { db } = simulate(s, false)
    const st = buildStandings(db).rows
    rows.push({ seed: s, margin: st[0].total - st[1].total, board: st.map((x) => `${x.name.split(' ')[0]} ${x.total}`).join(', ') })
  }
  rows.sort((a, b) => a.margin - b.margin || a.seed - b.seed)
  for (const x of rows.slice(0, 25)) console.log(`seed ${String(x.seed).padStart(3)}  margin ${x.margin}  ${x.board}`)
} else {
  const { db, calls } = simulate(SEED, true)
  const words = (ls: string[]) => ls.join(' ').split(/\s+/).filter(Boolean).length
  const out: string[] = [
    'RADIO CALL — PRETEND TRIP',
    `Seed ${SEED}${EVERY > 1 ? `, a live call every ${EVERY} holes` : ', a live call after every hole'}. Regenerate: npm run radio:sim -- --seed ${SEED}${EVERY > 1 ? ` --every ${EVERY}` : ''}`,
    'Scores are invented. Courses, players, handicaps (seed values), and tee times are the real seed data, the purse is the live one;',
    `everyone plays the ${TEE_NAME} tees. Lines in [brackets] are context for you, not spoken. Times assume the phone's voice.`,
    'PBP: is the play-by-play announcer, KYLE: is Kyle in the booth.',
    '',
    `Final standings: ${weekBoard(db)}`,
    `${calls.length} calls, ${Math.round(calls.reduce((s, c) => s + words(c.lines), 0) / WORDS_PER_SECOND / 60)} minutes of radio in all.`,
    `Kyle appears in ${calls.filter((c) => c.lines.some((l) => l.startsWith(HOST)) || /reached out to Kyle|Kyle has declined|booth is empty|Kyle has (no comment|left the booth|asked)/.test(c.lines.join(' '))).length} of them.`,
    '',
  ]
  calls.forEach((c, i) => {
    const w = words(c.lines)
    out.push(`──── ${i + 1}. ${c.label}  (${w} words, ~${Math.round(w / WORDS_PER_SECOND)}s) ────`)
    for (const x of c.context) out.push(`[${x}]`)
    out.push('')
    for (const l of c.lines) {
      const { host, text } = splitSpeaker(l)
      out.push(`${host ? 'KYLE:' : 'PBP: '} ${text}`)
    }
    out.push('')
  })
  writeFileSync(OUT, out.join('\n'))
  console.log(`${calls.length} calls → ${OUT}`)
}
