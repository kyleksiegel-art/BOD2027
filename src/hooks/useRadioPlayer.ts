import { useEffect, useRef, useState } from 'react'
import { useRadioCall, useRadioMemory } from '@/lib/data/selectors'
import { logCall, markCallHeard, radioMemory, removeLoggedCall, restoreLoggedCall, type LoggedCall } from '@/lib/data/callLog'
import { HOST_REVEAL_KEY } from '@/lib/data/radioCall'
import { speechAvailable } from '@/lib/speech/speak'
import { playCall, stopCall, voiceAvailable } from '@/lib/speech/voice'

/**
 * Plays the radio call: a fresh take for right now (avoiding lines this phone has heard lately,
 * then logging it), or a replay of an earlier call word for word. Shared by the Field Report's
 * secret triple tap and the Admin card. Kyle's cloned voice when there's signal, the phone's own
 * voice otherwise (`voice.ts`). Everything starts synchronously inside the tap — iOS only starts
 * audio from a gesture — so the memory is read ahead of time by a live query.
 *
 * A call counts as heard once it plays to the end, not when it is tapped. `rehearsal` (the Admin
 * card) also never uses up Kyle's reveal in the opener: that is for the group, on the first tee.
 */
export function useRadioPlayer({ rehearsal = false }: { rehearsal?: boolean } = {}) {
  const call = useRadioCall()
  const memory = useRadioMemory()
  const [playing, setPlaying] = useState<string | null>(null) // 'now', or the `at` of a replay
  const [removed, setRemoved] = useState<LoggedCall | null>(null) // the last delete, for Undo
  const token = useRef(0)
  useEffect(() => stopCall, [])

  const speak = (id: string, lines: string[], key = id, onEnd?: () => void) => {
    const mine = ++token.current
    setPlaying(id)
    // A cancelled call's own "done" must not clear the one that replaced it.
    playCall(key, lines, () => {
      if (token.current !== mine) return
      setPlaying(null)
      onEnd?.()
    })
  }

  const stop = () => {
    token.current++
    stopCall()
    setPlaying(null)
  }

  const available = speechAvailable() || voiceAvailable()

  return {
    call,
    calls: memory?.calls ?? [],
    playing,
    available,
    playNow() {
      if (!call || !available) return
      const heard = radioMemory(memory?.calls ?? [], call.roundNumber, call.through)
      const { lines, used, lead, spent } = call.compose(Math.random, new Set(memory?.recent ?? []), heard)
      const at = new Date().toISOString()
      const keep = rehearsal ? spent.filter((x) => x !== HOST_REVEAL_KEY) : spent
      let logged: Promise<void> = Promise.resolve()
      speak('now', lines, at, () => void logged.then(() => markCallHeard(at)))
      logged = logCall({ at, label: call.label, lines, round: call.roundNumber, through: call.through, lead, spent: keep, heard: false }, used)
    },
    replay(c: LoggedCall) {
      if (!available) return
      speak(c.at, c.lines)
    },
    stop,
    removed,
    remove(c: LoggedCall) {
      if (playing === c.at) stop()
      setRemoved(c)
      void removeLoggedCall(c.at)
    },
    undoRemove() {
      if (!removed) return
      setRemoved(null)
      void restoreLoggedCall(removed)
    },
  }
}
