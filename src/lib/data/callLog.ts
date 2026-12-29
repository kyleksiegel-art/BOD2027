import { db } from '@/lib/db'
import type { CallMemory } from './radioCall'

/**
 * The radio call's memory on this phone (Kyle 2026-10-11), kept in `sync_meta` like the last
 * crash — local-only, never a server mirror, no schema change:
 *
 *  - `radio_calls`  — the last CALL_LOG_MAX calls played, word for word, so Admin can replay one.
 *  - `radio_recent` — the line templates used lately, so the next call avoids them (see
 *                     radioCall.ts `signature`). Capped; the oldest fall off and come back.
 *
 * Never throws: a phone that can't write here just loses its replay list, not the call.
 */

export const CALL_LOG_KEY = 'radio_calls'
export const RECENT_KEY = 'radio_recent'
export const CALL_LOG_MAX = 20
export const RECENT_MAX = 160

export interface LoggedCall {
  at: string // ISO, when it played
  label: string // "Round 2 · live, through 12"
  lines: string[]
  /** The round and holes finished when it played, so the next call starts after it. Absent on older entries. */
  round?: number
  through?: number
  /** The sole lead the call stated, naming the leader: what a later call may call back to. */
  lead?: { leaderId: string; gap: number } | null
  /** Callback keys the call used, so none is used twice. */
  spent?: string[]
  /** False until the call plays to its end. One stopped early (or still loading) was never
   *  heard, so it uses nothing up. Absent on older entries, which count. */
  heard?: boolean
}

/** Calls older than this belong to another day (or a test run): never part of what was heard. */
export const MEMORY_WINDOW_MS = 12 * 60 * 60 * 1000

/**
 * The last hole of `round` a played call already covered, so the next live call reports what
 * happened since. A call logged at more holes than are now in (a round cleared or reset since)
 * doesn't count.
 */
export function lastHeardHole(calls: LoggedCall[], round: number, through: number): number | undefined {
  for (const c of calls) {
    if (c.round !== round || c.through === undefined) continue
    if (c.through <= through) return c.through
  }
  return undefined
}

/**
 * What the listener has heard this round, from calls that actually played (the log is written
 * only when a call is spoken; previews and the simulator's own tests never reach it): the last
 * hole covered, the leads stated, the callbacks used. Only the last 12 hours count, so a test
 * run last week or the same round number on another trip is never "remembered". A deleted call
 * leaves the log, so what it said is forgotten with it.
 */
export function radioMemory(calls: LoggedCall[], round: number, through: number, now = Date.now()): CallMemory {
  const recent = calls.filter((c) => {
    if (c.heard === false) return false
    const t = Date.parse(c.at)
    return Number.isFinite(t) && now - t <= MEMORY_WINDOW_MS && now - t >= -60_000
  })
  const thisRound = recent.filter((c) => c.round === round && c.through !== undefined && c.through <= through)
  return {
    since: lastHeardHole(recent, round, through),
    heard: thisRound.filter((c) => c.lead).map((c) => ({ through: c.through!, leaderId: c.lead!.leaderId, gap: c.lead!.gap })),
    spent: recent.flatMap((c) => c.spent ?? []),
    // The host sits out the call after one he was in (or refused to be in).
    hostLast: (recent.slice().sort((a, b) => b.at.localeCompare(a.at))[0]?.spent ?? []).some((k) => k.startsWith('host')),
  }
}

export async function readCallLog(): Promise<LoggedCall[]> {
  try {
    const row = await db.sync_meta.get(CALL_LOG_KEY)
    return Array.isArray(row?.value) ? (row!.value as LoggedCall[]) : []
  } catch {
    return []
  }
}

export async function readRecentSignatures(): Promise<string[]> {
  try {
    const row = await db.sync_meta.get(RECENT_KEY)
    return Array.isArray(row?.value) ? (row!.value as string[]) : []
  } catch {
    return []
  }
}

/** Record a call that just played: newest first in the log, its templates onto the recent list. */
export async function logCall(call: LoggedCall, used: string[]): Promise<void> {
  try {
    const [log, recent] = await Promise.all([readCallLog(), readRecentSignatures()])
    const nextRecent = [...used, ...recent.filter((s) => !used.includes(s))].slice(0, RECENT_MAX)
    await db.sync_meta.bulkPut([
      { key: CALL_LOG_KEY, value: [call, ...log].slice(0, CALL_LOG_MAX) },
      { key: RECENT_KEY, value: nextRecent },
    ])
  } catch {
    // Best effort: the call already played.
  }
}

/** The call played to its end: from here on it counts as heard. */
export async function markCallHeard(at: string): Promise<void> {
  try {
    const log = await readCallLog()
    await db.sync_meta.put({ key: CALL_LOG_KEY, value: log.map((c) => (c.at === at ? { ...c, heard: true } : c)) })
  } catch {
    // Best effort.
  }
}

/**
 * Drop one call from the replay list (Admin's swipe-to-remove). Its templates stay on the recent
 * list, so a take Kyle didn't like still won't come straight back.
 */
export async function removeLoggedCall(at: string): Promise<void> {
  try {
    const log = await readCallLog()
    await db.sync_meta.put({ key: CALL_LOG_KEY, value: log.filter((c) => c.at !== at) })
  } catch {
    // Best effort.
  }
}

/** Put a removed call back where it was (Undo). The log stays newest first and capped. */
export async function restoreLoggedCall(call: LoggedCall): Promise<void> {
  try {
    const log = (await readCallLog()).filter((c) => c.at !== call.at)
    const next = [...log, call].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
    await db.sync_meta.put({ key: CALL_LOG_KEY, value: next.slice(0, CALL_LOG_MAX) })
  } catch {
    // Best effort.
  }
}
