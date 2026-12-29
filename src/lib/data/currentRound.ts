// Which round is "the round in play", in one place. Home, Standings, Enter, the strokes card
// and the radio call all ask here, so they can never follow different rounds.
//
// It is the LATEST live round, not the first one found: starting Friday's round before
// Thursday's has been finalized leaves two rounds in progress, and following the older one
// opened Enter on Thursday, where Friday's scores would have overwritten it.
import type { RoundRow } from './types'

export function currentLiveRoundNumber(rounds: Pick<RoundRow, 'round_number' | 'status'>[]): number | null {
  const live = rounds.filter((r) => r.status === 'in_progress').map((r) => r.round_number)
  return live.length > 0 ? Math.max(...live) : null
}
