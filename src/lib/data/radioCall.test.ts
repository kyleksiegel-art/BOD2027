import { describe, expect, it } from 'vitest'
import { buildRadioCall as buildTaggedCall, HOST, signature, splitSpeaker } from './radioCall'
import { stripTags } from '@/lib/speech/tags'
import { lastHeardHole, radioMemory, logCall, readCallLog, readRecentSignatures, removeLoggedCall, restoreLoggedCall, CALL_LOG_MAX } from './callLog'
import { db as dexie } from '@/lib/db'
import type { Db } from './compute'
import { reportDb, weekDb, ROUND_ONE, ROUND_TWO } from '@/test/reportFixture'
import type { FixturePlayer } from '@/test/reportFixture'
import { buildFieldStory } from './fieldStory'
import { buildRoundReport } from './report'
import { pickVoice } from '@/lib/speech/speak'

const PURSE = { key: 'purse_amounts', value: { round_winner_cents: 5000, champ_first_cents: 60000, champ_second_cents: 20000 } }
const first = () => 0 // always the first line of every pool

// The words, as a listener hears them: delivery tags ([excited] …) are for the voice, not the script.
// The host's speaker mark stays. `buildTaggedCall` is the call exactly as the voice gets it.
const plain = (lines: string[]) => lines.map((l) => (l.startsWith(HOST) ? HOST + stripTags(l.slice(HOST.length)) : stripTags(l)))
function buildRadioCall(...args: Parameters<typeof buildTaggedCall>) {
  const vm = buildTaggedCall(...args)
  if (!vm) return vm
  return {
    ...vm,
    script: (rand?: () => number) => plain(vm.script(rand)),
    compose: (...a: Parameters<typeof vm.compose>) => {
      const r = vm.compose(...a)
      return { ...r, lines: plain(r.lines) }
    },
  }
}

/** The real Round 1, live with the whole group through `thru`. */
function live(thru: number): Db {
  const db = reportDb(ROUND_ONE, { status: 'in_progress', ctp: { 6: 2, 8: 2, 14: 2, 16: 1 } })
  return { ...db, scores: db.scores.filter((s) => s.hole_number <= thru), settings: [PURSE] }
}
const call = (db: Db, today = '2027-02-04') => {
  const vm = buildRadioCall(db, today)!
  return { phase: vm.phase, lines: vm.script(first) }
}

describe('buildRadioCall', () => {
  it('picks its segments by where the round is', () => {
    expect([0, 2, 6, 9, 12, 16, 18].map((t) => call(live(t)).phase)).toEqual(['preview', 'early', 'front', 'turn', 'back', 'closing', 'final'])
  })

  it('previews the first tee: who gets shots, a clean slate, the 1st', () => {
    const { lines } = call(live(0))
    expect(lines).toContain('Chris gets eight shots and Kyle four, and Jon and Adam play off scratch.')
    expect(lines.some((l) => /^First up, the 1st: a par 4\./.test(l))).toBe(true)
    expect(lines).toContain('Kyle and Chris get a shot there.')
  })

  it('opens the whole trip on the first tee of round 1', () => {
    const db = live(0)
    db.settings = [{ key: 'purse_amounts', value: { buy_in_per_player_cents: 25000, champ_first_cents: 60000, champ_second_cents: 20000, round_winner_cents: 5000 } }]
    const vm = buildRadioCall(db, '2027-02-04')!
    expect(vm.compose(first).lines.slice(0, 14)).toEqual([
      'Good afternoon, friends.',
      'There are places in golf where time seems to stand still. This is one of them.',
      'The afternoon light on the dunes. The wind in the tall grass. The quiet belief, in the heart of every man here, that this is the year.',
      'Welcome to the Board of Directors Classic, twenty twenty-seven. A tradition like several others.',
      'Over the next four days, the Red, the Blue, the Black and Bone Valley will ask their questions. Four men will answer most of them incorrectly.',
      'And at the end of it all, there is a trophy.',
      'A brand-new trophy. No man has ever lifted it. On Sunday, that changes.',
      "The champion will also receive $600. But it's about the trophy.",
      'Each day, the winner of the round receives $50. And, on top of that, a collectible sports card.',
      'Presented by Foundation Point Holdings, LLC.',
      'Jon Aronson and Chris Denove, who return as co-champions. Adam Hersh, the inaugural champion. Their names are part of the history of this event.',
      'And then, there is Kyle Siegel. The only member of the field yet to win this championship. Never finished better than third.',
      "[Kyle] Alright, I don't know that we needed to include that.",
      'Well, good afternoon, Kyle.',
    ])
    expect(vm.compose(first).lines).toContain('[Kyle] Hi, Kyle Siegel. Nice to meet you.')
    // Once Kyle's entrance has been heard, a replay gets the longer opener.
    const { lines } = vm.compose(first, new Set(), { spent: ['host-reveal'] })
    expect(lines[0]).toMatch(/welcome to the Board of Directors Classic/)
    expect(lines).toContain("Let's meet the field. Returning co-champions, Jon Aronson and Chris Denove. Adam Hersh, inaugural champion.")
    expect(lines).toContain("Here's the road ahead: the Red today, the Blue on Friday, the Black on Saturday and Bone Valley on Sunday.")
    expect(lines).toContain('$1000 on the line. $600 for the champion, $200 for second, and $50 to whoever wins each round. And on top of the money, every round winner gets a collectible sports card, presented by Foundation Point Holdings, LLC. And for the first time, a brand-new trophy goes to the champion. Plus closest to the pin, settled at the nineteenth hole, like gentlemen. And yes, the shits are on. All week.')
    // Round 2's preview is not the trip opener.
    const r2 = { ...reportDb(ROUND_ONE), settings: [PURSE] }
    const second = r2.rounds.find((r) => r.round_number === 2)!
    r2.round_players = [...r2.round_players, ...r2.round_players.map((rp) => ({ ...rp, round_id: second.id }))]
    expect(call(r2, second.date).lines.join(' ')).not.toMatch(/meet the field/)
  })

  it('at the turn reviews the front nine and sets up the 10th', () => {
    const { lines } = call(live(9))
    expect(lines[0]).toMatch(/the Red/)
    expect(lines).toContain('On the front nine, Chris has been the best player on property, with 25 points.')
    expect(lines).toContain('Adam brought up the rear with 9.')
    expect(lines).toContain("At the turn, it's Chris 25, Kyle 15, Jon 11, Adam 9.")
    // Nobody gets a shot on the 10th and it's a par 4, so it isn't worth naming.
    expect(lines.join(' ')).not.toMatch(/the 10th/)
    expect(lines.join(' ')).not.toMatch(/Back to you/)
  })

  it('down the stretch: the last two holes, the last nine, the finish', () => {
    const { lines } = call(live(16))
    // The last two holes are called, not read out: the quiet 15th is skipped, the 16th had a winner.
    expect(lines).toContain('Chris wins the 16th outright with a net birdie. The lead grows to 11. Kyle wins closest to the pin there.')
    expect(lines.join(' ')).not.toMatch(/On the 15th:/)
    // The quiet 17th isn't announced on its own, so the finish names both.
    expect(lines).toContain('Still to come: the 17th, a par 4 and the 18th, a par 5, to finish.')
    // The last nine is reviewed once a round, on the call that covers the 14th.
    expect(call(live(14)).lines.some((l) => l.startsWith('Over the last nine holes'))).toBe(true)
    expect(lines.some((l) => l.startsWith('Over the last nine holes'))).toBe(false)
    // Only CTPs already won count.
    expect(call(live(2)).lines.join(' ')).not.toMatch(/closest to the pins today/)
  })

  it('a half-finished hole puts the group on it', () => {
    const db = live(12)
    const r1 = reportDb(ROUND_ONE, { status: 'in_progress' })
    db.scores = [...db.scores, ...r1.scores.filter((s) => s.hole_number === 13 && /^0000000[13]/.test(s.player_id))]
    const { lines } = call(db)
    expect(lines).toContain('On the 13th, Kyle and Chris are in. Jon and Adam still to post.')
    expect(lines.some((l) => l.startsWith('The group is on the 13th'))).toBe(true)
  })

  it('wraps a final round with the week, the money and what is next', () => {
    const db = { ...reportDb(ROUND_ONE, { ctp: { 6: 2 } }), settings: [PURSE] }
    const { phase, lines } = call(db)
    expect(phase).toBe('final')
    expect(lines).toContain('Final scores: Chris 44, Kyle 36, Jon 31, Adam 27.')
    expect(lines.join(' ')).not.toMatch(/Pars all round|On the \d+(st|nd|rd|th):/)
    expect(lines).toContain('If it ended right now, Chris takes home $600 and Kyle $200.')
    expect(lines).toContain('Next up: the Blue.')
  })

  it('calls the wrap like a highlights show: result, money, play of the day, the field, a blooper', () => {
    const db = { ...reportDb(ROUND_ONE, { ctp: { 6: 2, 8: 2, 14: 2, 16: 1 } }), settings: [PURSE] }
    const { lines } = call(db)
    expect(lines.slice(1, 14)).toEqual([
      "Chris wins round 1, and it wasn't close. 44 points, 8 clear of Kyle.",
      'Final scores: Chris 44, Kyle 36, Jon 31, Adam 27.',
      "That's $50 to Chris.",
      'And on top of the money, a sports card for Chris, presented by Foundation Point Holdings, LLC.',
      'Kyle, your thoughts on the round?',
      '[Kyle] Chris by 8. Not much to analyze.',
      'Chris took the lead on the 2nd and never gave it back. It got as big as 12 after the 11th.',
      "Play of the day. The par-5 7th. Chris makes a true eagle, while the other three walk off with nothing. No strokes. No asterisk. Chris's lead went from 3 to 7 on one hole. That was the round.",
      'Honorable mention: Jon, with a true eagle on the last. Too late to matter, but it will come up at dinner. Repeatedly.',
      "Kyle finishes second on 36. Kyle actually won the back nine with 21, but gave Chris a 10-point head start at the turn. You can't do that.",
      '11 going out, 20 coming home. Somebody tell Jon the round starts on the 1st.'.replace(/^/, 'Jon is third on 31. '),
      'Adam brings up the rear on 27. But Adam won three closest to the pins. Last on the card, first to the cash.',
      "Kyle, you've got the back nine grades.",
    ])
    // Every take names all four players and the winner's money.
    for (const r of [0.3, 0.6, 0.99]) {
      const take = buildRadioCall(db, '2027-02-04')!.script(() => r).join(' ')
      for (const name of ['Chris', 'Kyle', 'Jon', 'Adam']) expect(take).toContain(name)
      expect(take).toMatch(/the money\b.*sports card.*presented by Foundation Point Holdings, LLC\./)
      expect(take).toMatch(/\$50/)
    }
  })

  it("previews the next round on its morning once it's set up", () => {
    const db = { ...reportDb(ROUND_ONE), settings: [PURSE] }
    const r2 = db.rounds.find((r) => r.round_number === 2)!
    db.round_players = [...db.round_players, ...db.round_players.map((rp) => ({ ...rp, round_id: r2.id }))]
    expect(call(db, '2027-02-04').phase).toBe('final')
    const { phase, lines } = call(db, r2.date)
    expect(phase).toBe('preview')
    expect(lines.some((l) => /Chris leads Kyle by 8|Chris on top, 8 ahead of Kyle/.test(l))).toBe(true)
  })

  it('ends the trip after the last round: champion, standings, money, CTP king', () => {
    const db = reportDb(ROUND_ONE, { ctp: { 6: 2, 8: 2, 14: 2, 16: 1 } })
    db.rounds = db.rounds.map((r) => (r.round_number === 1 ? r : { ...r, status: 'abandoned' as const }))
    db.settings = [PURSE]
    const { phase, lines } = call(db)
    expect(phase).toBe('final')
    expect(lines[0]).toBe("That's it. 18 holes. The Board of Directors Classic, twenty twenty-seven, is in the books.")
    expect(lines).toContain('Chris Denove is your champion!')
    expect(lines).toContain('Final standings. Chris, 44. Kyle, 36. Jon, 31. Adam, 27.')
    expect(lines).toContain('$600 to the champion. $200 to Kyle.')
    expect(lines).toContain('And Adam Hersh! Last on the card, but with three closest to the pins, the closest to the pin king of Streamsong.')
    expect(lines.join(' ')).toMatch(/the shits/)
    expect(lines.join(' ')).not.toMatch(/settl[a-z]* (up )?the shits|shits (are|is|get) (settled|paid)/)
    expect(lines.join(' ')).not.toMatch(/Next up/)
  })

  it('labels what the call covers, for the Admin card', () => {
    const labels = [0, 9, 12, 18].map((t) => buildRadioCall(live(t), '2027-02-04')!.label)
    expect(labels).toEqual(['Trip opener, first tee', 'Round 1 · the turn', 'Round 1 · live, through 12', 'Round 1 · round wrap'])
    const db = reportDb(ROUND_ONE)
    db.rounds = db.rounds.map((r) => (r.round_number === 1 ? r : { ...r, status: 'abandoned' as const }))
    expect(buildRadioCall(db, '2027-02-04')!.label).toBe('Trip finale')
  })

  it('names only, never a pronoun; nothing a voice trips on', () => {
    const all = [0, 2, 6, 9, 12, 16, 18].flatMap((t) => [0, 0.5, 0.99].flatMap((r) => buildRadioCall(live(t), '2027-02-04')!.script(() => r))).join(' ')
    expect(all).not.toMatch(/\b(he|his|him|she|her)\b/i)
    expect(all).not.toMatch(/CTP|–|—|\.\s*\./)
    // Full names only on the trip's first tee (the field and its history), never mid-round.
    const midRound = [2, 6, 9, 12, 16, 18].flatMap((t) => buildRadioCall(live(t), '2027-02-04')!.script(() => 0.5)).join(' ')
    expect(midRound).not.toMatch(/Aronson|Siegel|Hersh|Denove/)
  })
})

describe('a hole in one', () => {
  // Kyle holes the tee shot on the par-3 14th. One swing is never "a true eagle".
  const aced = (thru: number, status: 'in_progress' | 'final' = 'in_progress'): Db => {
    const db = reportDb(ROUND_ONE, { status, ctp: { 14: 1 } })
    const scores = db.scores.map((s) => (s.hole_number === 14 && s.player_id.startsWith('00000001') ? { ...s, gross_strokes: 1 } : s))
    return { ...db, scores: scores.filter((s) => s.hole_number <= thru), settings: [PURSE] }
  }

  it('the announcer loses it on the hole, and never calls it an eagle', () => {
    for (const r of [0, 0.4, 0.99]) {
      const lines = buildRadioCall(aced(14), '2027-02-04')!.script(() => r)
      const callLine = lines.find((l) => /hole in one/i.test(l))!
      expect(callLine).toMatch(/Kyle/)
      expect(callLine).toMatch(/!/)
      expect(lines.join(' ')).not.toMatch(/Kyle[^.]*true eagle|true eagle[^.]*14th/)
    }
    expect(buildRadioCall(aced(14), '2027-02-04')!.script(() => 0)).toContain(
      'Stop everything. Stop everything! Kyle has made a hole in one on the 14th! A hole in one! One swing, one ball, bottom of the cup! Safe to say that wins closest to the pin. The drinks tonight are on Kyle. Those are the rules. Oh, and Chris leads by 8.',
    )
  })

  it('stays in the call for the rest of the round and is the play of the day', () => {
    expect(buildRadioCall(aced(17), '2027-02-04')!.script(() => 0).join(' ')).toMatch(/Kyle made a hole in one on the 14th today/)
    const wrap = buildRadioCall(aced(18, 'final'), '2027-02-04')!.script(() => 0)
    expect(wrap).toContain('Play of the day, play of the trip, play of a lifetime. The par-3 14th. Kyle makes a hole in one. A hole in one! One swing. Bottom of the cup.')
    expect(wrap.join(' ')).toMatch(/Honorable mention: Chris, with a true eagle on the 7th/)
  })

  it('the Field Report and the round report say hole in one too', () => {
    const story = buildFieldStory(aced(18, 'final'))!.entries.map((e) => e.segs.map((x) => x.text).join('')).join(' ')
    expect(story).toMatch(/Kyle makes a hole in one/)
    const report = buildRoundReport(1, aced(18, 'final'))!.paragraphs.map((p) => p.map((x) => x.text).join('')).join(' ')
    expect(report).toMatch(/hole in one/)
    expect(report).not.toMatch(/eagle on the (par-3 )?14th/)
  })
})

describe('the calls as a broadcast', () => {
  it('a true eagle is shouted on the hole, once, with what it did to the lead', () => {
    const lines = call(live(7)).lines
    expect(lines).toContain('Stop everything. Chris just made a true eagle on the par-5 7th! No strokes. No asterisk. The other three took zeros. The lead goes from 3 to 7.')
    expect(lines.filter((l) => /true eagle/.test(l))).toHaveLength(1)
  })

  it('calls closest to the pin on the hole, even a quiet one', () => {
    expect(call(live(6)).lines).toContain('Adam wins closest to the pin on the 6th.')
  })

  it('a blow-up hole is a story, in the call and on the blooper reel', () => {
    const boom = (db: Db) => ({ ...db, scores: db.scores.map((s) => (s.hole_number === 13 && s.player_id.startsWith('00000002') ? { ...s, gross_strokes: 9 } : s)) })
    expect(call(boom(live(13))).lines).toContain('Adam made a 9 on the par-5 13th. We counted twice.')
    const wrap = call(boom({ ...reportDb(ROUND_ONE), settings: [PURSE] })).lines
    expect(wrap).toContain('From the blooper reel. Adam made a 9 on the par-5 13th. A 9. We have the scorecard.')
  })

  it('the turn is a halftime show: play of the front nine, report cards, who needs a back nine', () => {
    const { lines } = call(live(9))
    expect(lines).toContain('Play of the front nine: Chris, a true eagle on the par-5 7th. Roll that one again.')
    // Kyle reads the grades (against the group's average on the nine), then answers for his own.
    const at = lines.indexOf("Kyle, you've got the report cards.")
    expect(lines.slice(at, at + 5)).toEqual([
      "Kyle, you've got the report cards.",
      HOST + "Chris gets an A. Kyle, a C. Jon and Adam, F's.",
      'Parents will be notified.',
      'And a C for yourself.',
      HOST + 'Grading on a curve.',
    ])
    expect(lines).toContain('Adam is 16 back and needs the back nine of a lifetime. Or a very good dinner.')
  })

  it('Kyle takes shots at the guys, about the card: a worse grade, a blow-up, the leader blanking', () => {
    // At the turn Kyle has a D and Adam an F: some takes go after Adam's grade, never a player's life.
    const takes = [0, 0.2, 0.4, 0.6, 0.8, 0.99].flatMap((r) => buildRadioCall(live(9), '2027-02-04')!.script(() => r))
    const host = takes.filter((l) => l.startsWith(HOST)).join(' ')
    expect(host).toMatch(/Better than Adam|Adam's F|Adam, an F|Adam got an F/)
    expect(host).not.toMatch(/Jon's F/) // the shot goes to the worst grade, the last on the card
  })

  it('everybody on a C is a joke, not a roll call', () => {
    // A tight back nine: everyone within two of the group's average is a C.
    const db = { ...reportDb(ROUND_ONE), settings: [PURSE] }
    const lines = call(db).lines
    const at = lines.indexOf("Kyle, you've got the back nine grades.")
    expect(lines.slice(at + 1, at + 4)).toEqual([
      HOST + "Everybody gets a C. I'm not reading four of them.",
      'Including yourself?',
      HOST + 'Especially myself.',
    ])
    expect(lines.join(' ')).not.toMatch(/Jon, a C/)
  })

  it('grades are against the group: a bad back nine is an F with how far behind', () => {
    // Adam blows up the back nine: an F, how far behind the group, and his worst number. The
    // rest pull ahead of a group average he drags down, so they move up.
    const db = { ...reportDb(ROUND_ONE), settings: [PURSE] }
    const jon = db.players.find((p) => p.name.startsWith('Adam'))!.id
    const kyle = db.players.find((p) => p.name.startsWith('Kyle'))!.id
    const holes = new Map(db.holes.map((h) => [h.hole_number, h.par]))
    db.scores = db.scores.map((x) =>
      x.player_id === jon && x.hole_number >= 10 ? { ...x, gross_strokes: (holes.get(x.hole_number) ?? 4) + 4, picked_up: false } : x,
    )
    const read = call(db).lines.find((l) => l.startsWith(HOST) && l.includes('Adam, an F'))!
    expect(read).toContain('Adam, an F. 15 worse than the group. An 8 on the 10th.')
    // Three on an A are read together, then each reason by name.
    expect(read).toMatch(/^\[Kyle\] Kyle, Jon and Chris get A's\. Kyle, a true birdie on the 12th\. Obviously\. Jon, a true eagle on the 18th\./)
    void kyle
  })

  it('Kyle has a word on the first tee of rounds 2 to 4', () => {
    // Round 1 final, round 2 not started: the preview carries one Kyle exchange.
    const base = weekDb([ROUND_ONE, ROUND_TWO])
    const r2 = base.rounds.find((r) => r.round_number === 2)!
    const db = {
      ...base,
      settings: [PURSE],
      rounds: base.rounds.map((r) => (r.id === r2.id ? { ...r, status: 'upcoming' as const } : r)),
      scores: base.scores.filter((x) => x.round_id !== r2.id),
    }
    const takes = [0, 0.3, 0.6, 0.99].map((r) => buildRadioCall(db, r2.date)!.script(() => r))
    for (const lines of takes) expect(lines.filter((l) => l.startsWith(HOST)).length).toBe(1)
    // Kyle is 8 back of Chris after round 1 (Chris 44, Kyle 36).
    expect(takes[0]).toContain("Kyle, you're 8 back of Chris. What's the plan?")
    expect(takes[0]).toContain(HOST + "It's a long way. Well, a medium way.")
  })

  it('after a later round, the wrap says what the day did to the week', () => {
    const db = { ...weekDb([ROUND_ONE, ROUND_TWO]), settings: [PURSE] }
    const { lines } = call(db, '2027-02-05')
    expect(lines).toContain('And the week has a new leader. Kyle started the day 8 behind Chris and ends it 4 in front.')
    expect(lines).toContain('Mover of the day: Jon, from 13 back to 9 back.')
    expect(lines).toContain('Two rounds to play.')
    expect(lines).toContain('If it ended right now, Kyle takes home $600 and Chris $200.')
    expect(lines.some((l) => l.startsWith('Chris finishes level with Adam on 30.'))).toBe(true)
  })

  it('the finale has a play of the trip and a line on everyone else\'s week', () => {
    const db = { ...weekDb([ROUND_ONE, ROUND_TWO]), settings: [PURSE] }
    db.rounds = db.rounds.map((r) => (r.round_number <= 2 ? r : { ...r, status: 'abandoned' as const }))
    const { lines } = call(db, '2027-02-05')
    expect(lines).toContain('Kyle Siegel is your champion!')
    // Two true eagles that week. Chris's left the other three with zeros and won the round; Jon's came on the last, too late.
    expect(lines).toContain("Play of the trip: Chris, a true eagle on the par-5 7th at the Red. We'll be talking about that one for a while.")
    // How the champion won the week, then a different angle on each of the others.
    expect(lines).toContain('Kyle did not lead the week until the last day. Eight back going into the Blue, and champion coming out of it.')
    expect(lines).toContain('Chris led the week after the Red and finished second. That one will sting.')
    expect(lines).toContain('Jon saved the best for last: 38 on the Blue.')
    expect(lines).toContain('Adam needed a day to get going: 27 on the Red, and never that bad again.')
  })
})

describe('a close finish', () => {
  it('the finale always calls the last hole when the trip was decided by three or fewer', () => {
    // Round 2 with Chris three better: the week ends Kyle 78, Chris 77. Both make net par on the last.
    const tight = ROUND_TWO.map((p) => (p.name.startsWith('Chris') ? { ...p, pts: p.pts.map((v, h) => (h < 3 ? v + 1 : v)) } : p))
    const db = { ...weekDb([ROUND_ONE, tight]), settings: [PURSE] }
    db.rounds = db.rounds.map((r) => (r.round_number <= 2 ? r : { ...r, status: 'abandoned' as const }))
    const { lines } = call(db, '2027-02-05')
    const i = lines.indexOf('One point. 36 holes, and it comes down to one point.')
    expect(i).toBeGreaterThan(0)
    expect(lines[i + 1]).toBe('It went to the last hole. Kyle came to the 18th tee one point ahead for the week and made a net par. Chris made a net par, and it was not enough.')
    // A four-point finish (the plain two-round week) gets no such line.
    const wide = { ...weekDb([ROUND_ONE, ROUND_TWO]), settings: [PURSE] }
    wide.rounds = wide.rounds.map((r) => (r.round_number <= 2 ? r : { ...r, status: 'abandoned' as const }))
    expect(call(wide, '2027-02-05').lines.join(' ')).not.toMatch(/last tee|18th tee/)
  })
})

describe('variety', () => {
  it('a template keeps its signature whoever and whatever it is about', () => {
    expect(signature("Chris has taken zeros on three straight holes. Thoughts and prayers.")).toBe(
      signature("Adam has taken zeros on two straight holes. Thoughts and prayers."),
    )
    expect(signature('Chris leads by 3.')).not.toBe(signature('Chris is 3 clear.'))
  })

  it('steers clear of the lines it used last time', () => {
    const vm = buildRadioCall(live(9), '2027-02-04')!
    const a = vm.compose(() => 0)
    const b = vm.compose(() => 0, new Set(a.used))
    expect(a.used.length).toBeGreaterThan(5)
    // Every pooled line of the second take is a different template from the first.
    const repeated = b.used.filter((sig) => a.used.includes(sig))
    expect(repeated).toEqual([])
    // Same facts, though.
    expect(b.lines.join(' ')).toMatch(/Chris/)
  })

  it('labels the champions when the field is introduced, and nowhere else', () => {
    const vm = buildRadioCall(live(0), '2027-02-04')!
    expect(vm.script(() => 0).join(' ')).toMatch(/Jon Aronson and Chris Denove, who return as co-champions\. Adam Hersh, the inaugural champion\./)
    const lines = vm.compose(() => 0, new Set(), { spent: ['host-reveal'] }).lines
    expect(lines).toContain("Let's meet the field. Returning co-champions, Jon Aronson and Chris Denove. Adam Hersh, inaugural champion.")
    const db = reportDb(ROUND_ONE)
    db.rounds = db.rounds.map((r) => (r.round_number === 1 ? r : { ...r, status: 'abandoned' as const }))
    const finale = buildRadioCall(db, '2027-02-04')!.script(() => 0).join(' ')
    expect(finale).not.toMatch(/returning|inaugural|defend|crown/)
  })
})

describe('callLog', () => {
  it('keeps the last calls, newest first, and remembers the templates used', async () => {
    await dexie.sync_meta.clear()
    for (let i = 0; i < CALL_LOG_MAX + 3; i++) await logCall({ at: `2027-02-04T18:${String(i).padStart(2, '0')}:00Z`, label: `Call ${i}`, lines: [`Line ${i}`] }, [`sig-${i}`])
    const log = await readCallLog()
    expect(log).toHaveLength(CALL_LOG_MAX)
    expect(log[0].label).toBe(`Call ${CALL_LOG_MAX + 2}`)
    expect((await readRecentSignatures())[0]).toBe(`sig-${CALL_LOG_MAX + 2}`)
  })

  it('removes one call and leaves its templates on the recent list', async () => {
    await dexie.sync_meta.clear()
    await logCall({ at: '2027-02-04T18:00:00Z', label: 'Keep', lines: ['a'] }, ['sig-keep'])
    await logCall({ at: '2027-02-04T18:05:00Z', label: 'Misfire', lines: ['b'] }, ['sig-misfire'])
    await removeLoggedCall('2027-02-04T18:05:00Z')
    expect((await readCallLog()).map((c) => c.label)).toEqual(['Keep'])
    expect(await readRecentSignatures()).toContain('sig-misfire')
  })

  it('restores a removed call to its place', async () => {
    await dexie.sync_meta.clear()
    for (const m of ['00', '05', '10']) await logCall({ at: `2027-02-04T18:${m}:00Z`, label: m, lines: [m] }, [])
    const [, middle] = await readCallLog()
    await removeLoggedCall(middle.at)
    await restoreLoggedCall(middle)
    expect((await readCallLog()).map((c) => c.label)).toEqual(['10', '05', '00'])
  })
})

describe('pickVoice', () => {
  const v = (name: string, lang = 'en-US', localService = true) => ({ name, lang, localService }) as SpeechSynthesisVoice
  it('prefers Premium, then Enhanced, and never a novelty voice', () => {
    expect(pickVoice([v('Samantha'), v('Zoe (Premium)'), v('Evan (Enhanced)')])!.name).toBe('Zoe (Premium)')
    expect(pickVoice([v('Samantha'), v('Evan (Enhanced)')])!.name).toBe('Evan (Enhanced)')
    expect(pickVoice([v('Zarvox'), v('Daniel', 'en-GB')])!.name).toBe('Daniel')
    expect(pickVoice([v('Thomas', 'fr-FR')])).toBeNull()
  })
})

describe('live updates lead with the news (2026-12-03)', () => {
  it('a quiet hole is a couple of lines: no welcome, no sign-off', () => {
    const vm = buildRadioCall(live(5), '2027-02-04')!
    const { lines } = vm.compose(first, new Set(), 4)
    expect(lines).toEqual([
      'Through 5 on the Red.',
      'Quiet on the 5th. Chris leads by 2, up from 1.',
      'Up next, the 6th: a par 3, one of the easiest on the card.',
      'Closest to the pin is up for grabs.',
    ])
    expect(lines.join(' ')).not.toMatch(/Back to you|More soon|Stay tuned/)
  })

  it('covers the holes since the last call heard, not the same hole twice', () => {
    const vm = buildRadioCall(live(8), '2027-02-04')!
    // Last heard after the 6th: the eagle on the 7th is the headline, and it goes first.
    const fresh = vm.compose(first, new Set(), 6).lines
    expect(fresh[0]).toMatch(/^Stop everything\. Chris just made a true eagle/)
    // Last heard after the 7th: the eagle was already called, so it isn't shouted again.
    const after = vm.compose(first, new Set(), 7).lines.join(' ')
    expect(after).not.toMatch(/Stop everything/)
    expect(vm.through).toBe(8)
  })

  it('a pick-up is said as a pick-up, not a zero', () => {
    const db = live(13)
    db.scores = db.scores.map((s) => (s.hole_number === 13 && s.player_id.startsWith('00000003') ? { ...s, gross_strokes: null, picked_up: true } : s))
    const text = buildRadioCall(db, '2027-02-04')!.script(first).join(' ')
    expect(text).toMatch(/Chris picks up on the 13th/)
    expect(text).not.toMatch(/Chris takes a zero/)
  })

  it('no take of any call signs off with "Back to you"', () => {
    for (const t of [0, 1, 4, 9, 12, 15, 17, 18])
      for (const r of [0, 0.3, 0.6, 0.99]) expect(buildRadioCall(live(t), '2027-02-04')!.script(() => r).join(' ')).not.toMatch(/back to you/i)
  })

  it('remembers the last hole a played call covered, per round', () => {
    const calls = [
      { at: '3', label: 'Round 2 · live, through 4', lines: [], round: 2, through: 4 },
      { at: '2', label: 'Round 1 · live, through 12', lines: [], round: 1, through: 12 },
      { at: '1', label: 'old entry', lines: [] },
    ]
    expect(lastHeardHole(calls, 1, 15)).toBe(12)
    expect(lastHeardHole(calls, 2, 6)).toBe(4)
    expect(lastHeardHole(calls, 3, 2)).toBeUndefined()
    // A round cleared since: the call covered more holes than are in now, so it doesn't count.
    expect(lastHeardHole(calls, 1, 3)).toBeUndefined()
  })
})

describe('the analyst (2026-12-03)', () => {
  it('puts a number on a head-to-head swing over the holes a call covers', () => {
    // Holes 7-10: Chris 12 points, Kyle 5. Chris and Kyle are first and second.
    const lines = buildRadioCall(live(10), '2027-02-04')!.compose(first, new Set(), { since: 6 }).lines
    expect(lines).toContain("That's a seven-point swing between Chris and Kyle since the 6th.")
  })

  it("names someone's last shot of the round", () => {
    // Kyle's strokes fall on the 1st, 2nd, 12th and 15th; Chris has the 16th still to come.
    const lines = buildRadioCall(live(14), '2027-02-04')!.compose(first, new Set(), { since: 13 }).lines
    expect(lines).toContain("Kyle and Chris get a shot there. It's Kyle's last shot of the round.")
  })

  const fill = (n: number) => Array(18).fill(n) as number[]
  /** A four-round week, the last round live through 17. */
  function lastDay(days: FixturePlayer[][]): Db {
    const db = weekDb(days)
    const r4 = db.rounds.find((r) => r.round_number === 4)!
    db.rounds = db.rounds.map((r) => (r.id === r4.id ? { ...r, status: 'in_progress' as const } : r))
    db.scores = db.scores.filter((x) => x.round_id !== r4.id || x.hole_number <= 17)
    return db
  }
  const field = (jon: number[], kyle: number[]): FixturePlayer[] => [
    { name: 'Jon Aronson', strokes: 0, pts: jon },
    { name: 'Kyle Siegel', strokes: 4, pts: kyle },
    { name: 'Adam Hersh', strokes: 0, pts: fill(1) },
    { name: 'Chris Denove', strokes: 8, pts: fill(1) },
  ]

  it('walking to the last tee: what the man in second needs for the championship', () => {
    const day = field(fill(2), fill(2))
    const ahead = field([4, ...fill(2).slice(1)], fill(2))
    const lines = buildRadioCall(lastDay([ahead, day, day, day]), '2027-02-07')!.script(first)
    expect(lines).toContain('For the championship: Jon leads Kyle by 2, one hole to play. Kyle needs two on Jon to draw level, three to win it outright.')
  })

  it('level going to the last, nobody getting a shot: one hole, straight up', () => {
    const day = field(fill(2), fill(2))
    const lines = buildRadioCall(lastDay([day, day, day, day]), '2027-02-07')!.script(first)
    expect(lines).toContain('Jon and Kyle are tied for the championship, and there\'s one hole left.')
    // The 18th is stroke index 17: Kyle's four strokes don't reach it.
    expect(lines).toContain('Neither gets a shot at the 18th. One hole, straight up, for the Board of Directors Classic.')
  })
})

describe('callbacks only to what was heard (2026-12-03)', () => {
  // Jon leads Kyle by 4 after the 4th, takes four zeros, and Kyle leads by 4 after the 8th.
  const JON = '00000000-0000-0000-0000-000000000000'
  const players: FixturePlayer[] = [
    { name: 'Jon Aronson', strokes: 0, pts: [3, 3, 2, 2, 0, 0, 0, 0, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2] },
    { name: 'Kyle Siegel', strokes: 4, pts: [2, 2, 1, 1, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2] },
    { name: 'Adam Hersh', strokes: 0, pts: Array(18).fill(1) },
    { name: 'Chris Denove', strokes: 8, pts: Array(18).fill(1) },
  ]
  const at = (thru: number, status: 'in_progress' | 'final' = 'in_progress') => {
    const db = reportDb(players, { status })
    return { ...db, scores: db.scores.filter((x) => x.hole_number <= thru) }
  }
  const heardJon = [{ through: 4, leaderId: JON, gap: 4 }]

  it('calls back to a lead the listener heard, once', () => {
    const vm = buildRadioCall(at(8), '2027-02-04')!
    const r = vm.compose(first, new Set(), { since: 4, heard: heardJon })
    expect(r.lines).toContain("We had Jon four clear after the 4th. We'd like that one back.")
    expect(r.spent).toContain('lost-lead:1:' + JON)
    // Spent: never again this round.
    expect(vm.compose(first, new Set(), { since: 4, heard: heardJon, spent: r.spent }).lines.join(' ')).not.toMatch(/Jon four clear/)
  })

  it('a corrected card, or a lead never heard, gets no callback', () => {
    const vm = buildRadioCall(at(8), '2027-02-04')!
    expect(vm.compose(first, new Set(), { since: 4, heard: [{ through: 4, leaderId: JON, gap: 5 }] }).lines.join(' ')).not.toMatch(/after the 4th/)
    expect(vm.compose(first, new Set(), { since: 4 }).lines.join(' ')).not.toMatch(/after the 4th/)
  })

  it('reports the lead it stated, for a later call to call back to', () => {
    const r = buildRadioCall(at(8), '2027-02-04')!.compose(first, new Set(), { since: 4 })
    expect(r.lead).toEqual({ leaderId: '00000001-0000-0000-0000-000000000000', gap: 4 })
  })

  it('the wrap remembers the lead that got away', () => {
    const lines = buildRadioCall(at(18, 'final'), '2027-02-04')!.compose(first, new Set(), { heard: heardJon }).lines
    expect(lines).toContain('Jon led by four after the 4th and finished four points back. In between, we had a golf tournament.')
  })

  it('memory comes only from calls played today, this round', () => {
    const now = Date.parse('2027-02-04T20:00:00Z')
    const calls = [
      { at: '2027-02-04T19:30:00Z', label: '', lines: [], round: 1, through: 8, lead: { leaderId: 'k', gap: 4 }, spent: ['a'] },
      { at: '2027-02-04T19:00:00Z', label: '', lines: [], round: 1, through: 4, lead: { leaderId: 'j', gap: 4 } },
      { at: '2027-02-04T18:00:00Z', label: '', lines: [], round: 2, through: 3, lead: { leaderId: 'x', gap: 9 } },
      { at: '2026-12-01T19:00:00Z', label: '', lines: [], round: 1, through: 2, lead: { leaderId: 'old', gap: 6 }, spent: ['old'] },
    ]
    expect(radioMemory(calls, 1, 9, now)).toEqual({
      since: 8,
      heard: [{ through: 8, leaderId: 'k', gap: 4 }, { through: 4, leaderId: 'j', gap: 4 }],
      spent: ['a'],
      hostLast: false,
    })
    // The round was cleared back to the 3rd: later calls don't count.
    expect(radioMemory(calls, 1, 3, now).since).toBeUndefined()
  })
})

describe('Kyle in the booth (2026-12-06)', () => {
  const KYLE = '00000001-0000-0000-0000-000000000000'
  const hostLines = (lines: string[]) => lines.filter((l) => l.startsWith(HOST))
  const withKyle = (pts: (h: number) => number, status: 'in_progress' | 'final' = 'final', thru = 18): Db => {
    const players = ROUND_ONE.map((p) => (p.name.startsWith('Kyle') ? { ...p, pts: p.pts.map((_, h) => pts(h)) } : p))
    const db = reportDb(players, { status })
    return { ...db, scores: db.scores.filter((s) => s.hole_number <= thru), settings: [PURSE] }
  }

  it('walks in on the trip opener once; a replay gets the short version', () => {
    const vm = buildRadioCall(live(0), '2027-02-04')!
    const a = vm.compose(first)
    expect(a.spent).toContain('host-reveal')
    expect(a.lines).toContain('[Kyle] Yeah, happy to be here. I was standing right here the whole time.')
    const b = vm.compose(first, new Set(), { spent: a.spent })
    expect(b.lines).toContain('[Kyle] We covered this.')
    expect(b.lines.join(' ')).not.toMatch(/standing right here/)
  })

  it('sits out the call after one he was in, and twice a round is the most off the live calls', () => {
    const vm = buildRadioCall(live(12), '2027-02-04')!
    const free = vm.compose(first, new Set(), { since: 9 })
    expect(free.spent.some((k) => k.startsWith('host:1:live'))).toBe(true)
    expect(hostLines(vm.compose(first, new Set(), { since: 9, hostLast: true }).lines)).toEqual([])
    const spent = ['host:1:live:swing:10', 'host:1:live:roast:11']
    const capped = vm.compose(first, new Set(), { since: 9, spent })
    expect(capped.spent.some((k) => k.startsWith('host'))).toBe(false)
    // Off the dice: rand near 1 keeps him out of a maybe.
    expect(hostLines(vm.compose(() => 0.99, new Set(), { since: 9 }).lines)).toEqual([])
  })

  it('every wrap asks him; his answer depends on how he played', () => {
    const won = buildRadioCall(withKyle(() => 4), '2027-02-04')!.compose(first).lines
    expect(won).toContain('[Kyle] Yeah, how much time do we have?')
    const smoked = buildRadioCall(withKyle(() => 0), '2027-02-04')!.compose(first).lines
    expect(hostLines(smoked)).toEqual([])
    expect(smoked.join(' ')).toMatch(/Kyle has declined our invitation to rejoin the broadcast/)
    // Last, but close: everyone near net par, Kyle three back.
    const close = ROUND_ONE.map((p, i) => ({ ...p, strokes: 0, pts: p.pts.map((_, h) => (p.name.startsWith('Kyle') ? (h < 2 ? 1 : 2) : h === 0 ? 2 + (i % 2) : 2)) }))
    const last = buildRadioCall({ ...reportDb(close), settings: [PURSE] }, '2027-02-04')!.compose(first).lines
    expect(last).toContain('[Kyle] No.')
    expect(last).toContain('Fair enough.')
  })

  it('no comment on his own blow-up', () => {
    // A zero on a par 5 with a stroke is a gross 9: four over or worse.
    const base = withKyle(() => 2, 'in_progress', 2)
    const db = { ...base, scores: base.scores.map((x) => (x.player_id === KYLE && x.hole_number === 2 ? { ...x, gross_strokes: 10 } : x)) }
    const lines = buildRadioCall(db, '2027-02-04')!.compose(first, new Set(), { since: 1 }).lines.join(' ')
    expect(lines).toMatch(/We've asked Kyle for a word on the 2nd\. Kyle has no comment\./)
  })

  it('splits who says a line', () => {
    expect(splitSpeaker('[Kyle] The host.')).toEqual({ host: true, text: 'The host.' })
    expect(splitSpeaker('Who decided that?')).toEqual({ host: false, text: 'Who decided that?' })
  })
})
