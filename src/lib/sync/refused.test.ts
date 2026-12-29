// The weekend bugs from the 2026-12-28 audit that live in the outbox: a server outage must not
// use up a score's retries, and a refused write must stop out-ranking the server on this phone.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import { resetClientIdCache } from '@/lib/clientId'
import { saveRoundPlayersQueued } from '@/lib/data/admin'
import { SESSION_ID } from '@/lib/auth/session'
import { FakeServer } from '@/test/fakeServer'
import { resetClockCache } from './clock'
import { mergeStampedRows } from './merge'
import {
  MAX_ATTEMPTS, OutageError, enqueueCtp, enqueueScores, flushOutbox, isOutageStatus, setOnRefused, setTransport,
} from './outbox'
import type { ScorePayload, ScoreRow } from '@/lib/data/types'

const ROUND = 'aaaaaaaa-0000-0000-0000-000000000001'
const JON = 'bbbbbbbb-0000-0000-0000-00000000000a'
const OTHER = '22222222-2222-2222-2222-222222222222'
const cell = (gross: number): ScorePayload => ({ round_id: ROUND, player_id: JON, hole_number: 4, gross_strokes: gross, picked_up: false })
const serverRow: ScoreRow = {
  id: 'srv', ...cell(5), client_id: OTHER,
  client_updated_at_raw: '2026-01-01T00:00:00.000Z', client_updated_at_effective: '2026-01-01T00:00:00.000Z',
}
let server: FakeServer

beforeEach(async () => {
  await Promise.all([db.outbox, db.dead_letter, db.scores, db.ctp_results, db.round_players, db.sync_meta, db.session, db.tees].map((t) => t.clear()))
  resetClockCache()
  localStorage.setItem('bod2027.client_id', '11111111-1111-1111-1111-111111111111')
  resetClientIdCache()
  server = new FakeServer()
  setTransport(server.transport)
})
afterEach(() => setOnRefused(() => {}))

describe('a server outage', () => {
  it('knows an outage from a refusal', () => {
    expect([500, 502, 503, 504, 429, 408].every(isOutageStatus)).toBe(true)
    expect([400, 401, 403, 404, 409].some(isOutageStatus)).toBe(false)
  })

  it('costs no retries however long it lasts, and the score goes out afterwards', async () => {
    await enqueueScores([cell(6)])
    setTransport({ call: async () => { throw new OutageError('503') } })
    for (let i = 0; i < MAX_ATTEMPTS + 4; i++) expect((await flushOutbox()).status).toBe('offline')
    expect((await db.outbox.toArray())[0].attempts).toBe(0)
    expect(await db.dead_letter.count()).toBe(0)
    setTransport(server.transport)
    await flushOutbox()
    expect(server.scoreRows()[0].gross_strokes).toBe(6)
  })
})

describe('a refused write', () => {
  it('gives way to the server on the next fetch, and is kept in dead letter', async () => {
    const refused = vi.fn()
    setOnRefused(refused)
    await enqueueScores([cell(4)])
    server.refusals.set(`${ROUND}|${JON}|4`, 'round_final')
    await flushOutbox()
    expect(refused).toHaveBeenCalledOnce()
    await mergeStampedRows({ scores: [serverRow], ctp_results: [] })
    expect((await db.scores.get([ROUND, JON, 4]))?.gross_strokes).toBe(5)
    expect((await db.dead_letter.toArray())[0].payload).toMatchObject({ gross_strokes: 4 })
  })

  it('does the same for a closest to the pin', async () => {
    await enqueueCtp([{ round_id: ROUND, hole_number: 7, player_id: JON, distance_feet: null }])
    server.refusals.set(`${ROUND}|7`, 'round_final')
    await flushOutbox()
    expect((await db.ctp_results.get([ROUND, 7]))?.client_id).toBeUndefined()
  })

  it('leaves a newer edit to the same cell alone', async () => {
    await enqueueScores([cell(4)])
    // A second save lands while the first is in flight.
    setTransport({
      call: async () => {
        await enqueueScores([cell(3)])
        return [{ key: { round_id: ROUND, player_id: JON, hole_number: 4 }, applied: false, error: 'round_final', row: null }]
      },
    })
    await flushOutbox()
    const row = await db.scores.get([ROUND, JON, 4])
    expect(row?.gross_strokes).toBe(3)
    expect(row?.client_id).toBeTruthy()
  })
})

describe('saving tees without a server session', () => {
  const entry = { roundId: ROUND, playerId: JON, teeId: 'tee', indexUsed: 10, allowanceUsed: 1, capUsed: 18, status: 'playing' as const }
  const session = (offline: boolean) =>
    db.session.put({ id: SESSION_ID, token: offline ? '' : 'tok', expires_at: '2099-01-01T00:00:00Z', unlocked_at: '2027-02-04T12:00:00Z', offline })

  it('says it is only on this phone after an offline unlock, and sends after a real one', async () => {
    await session(true)
    expect((await saveRoundPlayersQueued([entry])).note).toMatch(/only/)
    expect(server.requests).toBe(0)
    await session(false)
    await flushOutbox()
    expect(server.roundPlayers.size).toBe(1)
  })

  it('claims nothing extra when it really was saved', async () => {
    await session(false)
    expect((await saveRoundPlayersQueued([entry])).note).toBeUndefined()
  })
})
