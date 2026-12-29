// Regressions from the 2026-12-28 audit: which round is live, abandoned rounds and their money,
// the recap after a countback, lead changes, arrows, prose that said something untrue.
import { describe, expect, it } from 'vitest'
import { reportDb, weekDb, ROUND_ONE, ROUND_TWO, type FixturePlayer } from '@/test/reportFixture'
import { computeHandicap, roundHalfAwayFromZero } from '@/lib/scoring'
import { buildAnnualReport } from './annualReport'
import { buildRoundDetail, buildRoundRecap, buildRoundsList, buildStandings, resolveRoundWinnerIds, roundPurses, type Db } from './compute'
import { currentLiveRoundNumber } from './currentRound'
import { buildFieldStory } from './fieldStory'
import { buildPlayerForm } from './form'
import { buildMoney } from './money'
import { buildRadioCall } from './radioCall'
import { radioMemory } from './callLog'
import { buildRoundReport } from './report'
import { nextRoundNumber } from './strokesCard'
import { stripTags } from '@/lib/speech/tags'

const PURSE = { key: 'purse_amounts', value: { buy_in_per_player_cents: 20000, champ_first_cents: 35000, champ_second_cents: 15000, round_winner_cents: 7500 } }
const NAMES = ['Jon Aronson', 'Kyle Siegel', 'Adam Hersh', 'Chris Denove']
const two = Array(18).fill(2) as number[]
/** Eighteen net pars with some holes changed. */
const card = (changes: Record<number, number> = {}) => two.map((v, i) => changes[i + 1] ?? v)
const field = (...cards: number[][]): FixturePlayer[] => cards.map((pts, i) => ({ name: NAMES[i], strokes: 0, pts }))
const setStatus = (db: Db, by: Record<number, Db['rounds'][number]['status']>): Db => ({
  ...db, settings: [PURSE], rounds: db.rounds.map((r) => ({ ...r, status: by[r.round_number] ?? r.status })),
})

describe('two rounds in progress', () => {
  it('every screen follows the later one', () => {
    const db = setStatus(weekDb([ROUND_ONE, ROUND_TWO]), { 1: 'in_progress', 2: 'in_progress' })
    expect(currentLiveRoundNumber(db.rounds)).toBe(2)
    expect(buildStandings(db).liveRound?.roundNumber).toBe(2)
    expect(nextRoundNumber(db)).toBe(2)
    expect(buildRadioCall(db, '2027-02-05')?.roundNumber).toBe(2)
  })
})

describe('an abandoned round', () => {
  it('shares its winner money over the others, so the trip still settles', () => {
    const db = setStatus(weekDb([ROUND_ONE, ROUND_TWO]), { 1: 'final', 2: 'final', 3: 'abandoned', 4: 'abandoned' })
    expect([...roundPurses(db).values()]).toEqual([15000, 15000, 0, 0])
    const m = buildMoney(db)
    expect(m.reconciliation).toMatchObject({ balanced: true, pendingCents: 0, awardedCents: 80000 })
    expect(m.transfers.length).toBeGreaterThan(0)
    expect(buildAnnualReport(db)).not.toBeNull()
  })

  it('changes nothing when every round counts', () => {
    expect([...roundPurses(setStatus(reportDb(ROUND_ONE), {})).values()]).toEqual([7500, 7500, 7500, 7500])
  })

  it('does not hide amounts that never added up', () => {
    const db = setStatus(weekDb([ROUND_ONE, ROUND_TWO]), { 1: 'final', 2: 'final', 3: 'abandoned', 4: 'abandoned' })
    db.settings = [{ ...PURSE, value: { ...PURSE.value, champ_first_cents: 90000 } }]
    expect(buildMoney(db).reconciliation.balanced).toBe(false)
  })
})

describe('a round decided on countback', () => {
  // The hardest hole (the 15th) goes to Kyle; Jon gets the point back on the easy 6th. Level on 37.
  const db = reportDb(field(card({ 6: 3 }), card({ 15: 3 }), card({ 1: 0 }), card({ 2: 0 })), { status: 'in_progress' })

  it('the recap lists the winner first and the loser second', () => {
    const r = buildRoundRecap(1, db)!
    expect(r.onCountback).toBe(true)
    expect(r.standing.map((x) => [x.name.split(' ')[0], x.position])).toEqual([['Kyle', 1], ['Jon', 2], ['Adam', 3], ['Chris', 3]])
  })

  it('every screen names the same winner before it is finalized', () => {
    const winner = resolveRoundWinnerIds(buildRoundDetail(1, db)!).ids[0]
    expect(buildRoundsList(db)[0].leaderName).toBe('Kyle Siegel')
    expect(buildPlayerForm(db).get(winner)!.strips[0].result.won).toBe(true)
    expect(buildMoney(db).rounds[0].roundWinner!.playerIds).toEqual([winner])
  })
})

describe('lead changes', () => {
  it('drawing level is not a lead change; a new sole leader is', () => {
    // Jon leads after 1, level after 2, Jon again after 3, level after 4, Kyle after 5.
    const r = buildRoundRecap(1, reportDb(field(card({ 1: 3, 3: 3 }), card({ 2: 3, 4: 3, 5: 3 }), card(), card())))!
    expect(r.holeLeaders.slice(0, 5).map((h) => h.leader !== null)).toEqual([true, false, true, false, true])
    expect(r.holeLeaders.filter((h) => h.flip).map((h) => h.holeNumber)).toEqual([5])
    expect(r.leadChangeCount).toBe(1)
  })
})

describe('position arrows', () => {
  it('two players level on points, split by the tiebreak, show no false movement', () => {
    // Day 1: Jon and Kyle both 37, Jon ahead on holes won. Day 2: the same cards again.
    const day = field(card({ 6: 3, 7: 3, 8: 1 }), card({ 15: 3 }), card({ 1: 0 }), card({ 2: 0 }))
    const before = buildStandings(setStatus(weekDb([day, day]), { 1: 'final', 2: 'upcoming' }))
    const after = buildStandings(setStatus(weekDb([day, day]), { 1: 'final', 2: 'final' }))
    const was = new Map(before.rows.map((r) => [r.playerId, r.position]))
    for (const r of after.rows) expect(r.positionChange).toBe(was.get(r.playerId)! - r.position)
  })
})

describe('round report', () => {
  const text = (db: Db) => {
    const r = buildRoundReport(1, db)!
    return `${r.headline} ${r.paragraphs.flat().map((x) => x.text).join('')}`
  }

  it('says a player led when he led, and does not call it holding on', () => {
    // Jon is one up on the last tee; Kyle birdies the 18th and Jon takes a zero.
    const t = text(reportDb(field(card({ 5: 3, 18: 0 }), card({ 18: 3 }), card({ 1: 0, 2: 0 }), card({ 3: 0, 4: 0 }))))
    expect(t).toMatch(/Kyle catches Jon on the last\./)
    expect(t).toMatch(/Jon led by 1 with \w+ to play, but Kyle won by 2/)
    expect(t).not.toMatch(/level with|held on|holds off/)
  })

  it('survives a round only one player played', () => {
    const db = reportDb(ROUND_ONE)
    db.round_players = db.round_players.map((rp, i) => (i === 0 ? rp : { ...rp, status: 'did_not_play' }))
    expect(text(db)).toMatch(/Jon takes the Red\. Jon was the only one out/)
  })
})

describe('handicap rounding', () => {
  it('rounds an exact half away from zero even when the float falls just short', () => {
    expect(roundHalfAwayFromZero(10.499999999999998)).toBe(11)
    expect(roundHalfAwayFromZero(-10.499999999999998)).toBe(-11)
    expect(roundHalfAwayFromZero(10.4991)).toBe(10)
    // Streamsong Black, Black/Silver, index 11.3: exactly 10.5.
    const r = computeHandicap({ index: 11.3, rating: 70.2, slope: 123, par: 72, allowancePct: 1, cap: 18 })
    expect(Math.abs(r.courseHandicapUnrounded - 10.5)).toBeLessThan(1e-9)
    expect(r.playingHandicap).toBe(11)
  })
})

describe('Field Report', () => {
  it('never says "no change" when the lead moved', () => {
    for (const t of [2, 5, 9, 14, 18]) {
      const db = reportDb(ROUND_ONE, { status: 'in_progress' })
      const story = buildFieldStory({ ...db, scores: db.scores.filter((s) => s.hole_number <= t) })!
      for (const e of story.entries) {
        const x = e.segs.map((q) => q.text).join('')
        if (/No change at the top/.test(x)) expect(x).toMatch(/still leads by|level at the top|All square/)
      }
    }
  })
})

describe('radio call', () => {
  const live = (cards: FixturePlayer[], thru: number) => {
    const db = reportDb(cards, { status: 'in_progress' })
    return { ...db, scores: db.scores.filter((s) => s.hole_number <= thru), settings: [PURSE] }
  }
  const takes = (db: Db, since?: number) =>
    Array.from({ length: 40 }, (_, i) =>
      buildRadioCall(db, '2027-02-04')!.compose(() => (i + 0.5) / 40, new Set(), since).lines.map((l) => stripTags(l)).join(' '))

  it('a quiet hole that moved the lead by one says so', () => {
    // Chris goes from 1 up to 2 up on the 5th.
    for (const t of takes(live(ROUND_ONE, 5), 4)) {
      expect(t).not.toMatch(/Nothing changes on|No movement on|changed nothing/)
      expect(t).toMatch(/leads by 2, up from 1/)
    }
  })

  it('at the turn, the leader birdies are read before the last-place line', () => {
    const b = [3, 3, 3, 2, 2, 2, 2, 2, 2]
    const cards = field([...b, ...two.slice(9)], card(), card(), card({ 1: 0, 2: 0, 3: 0 }))
    for (const t of takes(live(cards, 9))) expect(t.indexOf('true birdies')).toBeLessThan(t.indexOf('Chris brought up the rear'))
  })

  it('a hole count ending in one stays plural', () => {
    // Level for the championship on the last tee, with 17 played today and 54 before it.
    const cards = field(card(), card(), card({ 1: 0 }), card({ 2: 0 }))
    const db = weekDb([cards, cards, cards, cards])
    db.settings = [PURSE]
    db.rounds = db.rounds.map((r) => ({ ...r, status: r.round_number === 4 ? 'in_progress' : 'final' }))
    const r4 = db.rounds.find((r) => r.round_number === 4)!.id
    db.scores = db.scores.filter((s) => s.round_id !== r4 || s.hole_number <= 17)
    const all = Array.from({ length: 40 }, (_, i) => buildRadioCall(db, '2027-02-07')!.script(() => (i + 0.5) / 40).join(' ')).join(' ')
    expect(all).toMatch(/Seventy-one holes, and nothing between/)
    expect(all).not.toMatch(/Seventy-one hole,/)
  })

  it('a call stopped before the end uses nothing up', () => {
    const at = new Date().toISOString()
    const c = { at, label: 'x', lines: [], round: 1, through: 5, spent: ['host-reveal'], lead: { leaderId: 'a', gap: 4 } }
    expect(radioMemory([{ ...c, heard: false }], 1, 6)).toMatchObject({ since: undefined, heard: [], spent: [] })
    expect(radioMemory([{ ...c, heard: true }], 1, 6).spent).toEqual(['host-reveal'])
  })
})
