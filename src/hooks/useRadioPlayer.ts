import { useEffect, useRef, useState } from 'react'
import { useRadioCall, useRadioMemory } from '@/lib/data/selectors'
import { logCall, radioMemory, removeLoggedCall, restoreLoggedCall, type LoggedCall } from '@/lib/data/callLog'
import { speechAvailable } from '@/lib/speech/speak'
import { playCall, stopCall, voiceAvailable } from '@/lib/speech/voice'

/**
 * Plays the radio call: a fresh take for right now (avoiding lines this phone has heard lately,
 * then logging it), or a replay of an earlier call word for word. Shared by the Field Report's
 * secret triple tap and the Admin card. Kyle's cloned voice when there's signal, the phone's own
 * voice otherwise (`voice.ts`). Everything starts synchronously inside the tap — iOS only starts
 * audio from a gesture — so the memory is read ahead of time by a live query.
 */
export function useRadioPlayer() {
  const call = useRadioCall()
  const memory = useRadioMemory()
  const [playing, setPlaying] = useState<string | null>(null) // 'now', or the `at` of a replay
  const [removed, setRemoved] = useState<LoggedCall | null>(null) // the last delete, for Undo
  const token = useRef(0)
  useEffect(() => stopCall, [])

  const speak = (id: string, lines: string[], key = id) => {
    const mine = ++token.current
    setPlaying(id)
    // A cancelled call's own "done" must not clear the one that replaced it.
    playCall(key, lines, () => {
      if (token.current === mine) setPlaying(null)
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
      speak('now', lines, at)
      void logCall({ at, label: call.label, lines, round: call.roundNumber, through: call.through, lead, spent }, used)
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
