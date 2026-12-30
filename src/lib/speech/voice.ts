/**
 * The radio call as two voices (ElevenLabs, through the `radio-voice` Edge Function): the
 * play-by-play announcer, and Kyle's cloned voice on the lines marked as his. Falls back to
 * the phone's own voices (`speak.ts`) when there's no signal, the function
 * isn't configured, or the audio doesn't arrive in time.
 *
 * iOS only starts audio inside a tap, and the clip arrives after an await. So `playCall`
 * unlocks one shared <audio> element in the tap by playing a few milliseconds of silence,
 * then swaps the real clip in when it lands; the same element may play it then. It primes
 * speech the same way, so a fallback after the await is still allowed to talk. An <audio>
 * element (not Web Audio) also plays with the ring/silent switch on.
 */
import { supabaseAnonKey, supabaseUrl } from '@/lib/supabase'
import { getReachability } from '@/lib/sync/reachability'
import { speakLines, speechAvailable, stopSpeaking } from './speak'
import { splitSpeaker } from '@/lib/data/radioCall'

export const VOICE_TIMEOUT_MS = 25_000
const CACHE_MAX = 20

let audio: HTMLAudioElement | null = null
let silence: string | null = null
let current: { ctrl: AbortController; stopped: boolean; done: () => void } | null = null
// Clips heard this session, by call: a replay doesn't pay for the same words twice.
const cache = new Map<string, string>()

export function voiceAvailable(): boolean {
  return typeof window !== 'undefined' && typeof Audio !== 'undefined'
}

/**
 * What the Edge Function is sent: each line with who says it, the speaker mark taken off.
 * When the announcer reads two lines in a row, the second opens with `[pause]`: left alone the
 * model puts ~0.4 s between every line, which sounded rushed; this makes it ~0.75 s. Hand-offs
 * to and from Kyle keep the timing written into the scenes.
 */
export function voiceSegments(lines: string[]): { voice: 'pbp' | 'host'; text: string }[] {
  let prevPbp = false
  return lines.map((l) => {
    const { host, text } = splitSpeaker(l)
    const room = !host && prevPbp && !/^\[(long )?pause\]/.test(text)
    prevPbp = !host
    return { voice: host ? 'host' : 'pbp', text: room ? `[pause] ${text}` : text }
  })
}

/** 50 ms of silent 8 kHz mono WAV, built here so no asset is needed. */
function silentUrl(): string {
  if (silence) return silence
  const samples = 400
  const buf = new ArrayBuffer(44 + samples)
  const v = new DataView(buf)
  const str = (o: number, s: string) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)))
  str(0, 'RIFF'); v.setUint32(4, 36 + samples, true); str(8, 'WAVE')
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true)
  v.setUint32(24, 8000, true); v.setUint32(28, 8000, true); v.setUint16(32, 1, true); v.setUint16(34, 8, true)
  str(36, 'data'); v.setUint32(40, samples, true)
  for (let i = 0; i < samples; i++) v.setUint8(44 + i, 128) // 8-bit PCM silence is 128
  silence = URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }))
  return silence
}

function primeSpeech(): void {
  if (!speechAvailable()) return
  const u = new SpeechSynthesisUtterance(' ')
  u.volume = 0
  window.speechSynthesis.speak(u)
}

async function fetchVoice(lines: string[], signal: AbortSignal): Promise<Blob> {
  const res = await fetch(`${supabaseUrl}/functions/v1/radio-voice`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: supabaseAnonKey,
      Authorization: `Bearer ${supabaseAnonKey}`,
    },
    body: JSON.stringify({ segments: voiceSegments(lines) }),
    signal,
  })
  if (!res.ok) throw new Error(`radio-voice ${res.status}`)
  const blob = await res.blob()
  if (blob.size === 0) throw new Error('radio-voice empty')
  return blob
}

function remember(key: string, url: string): void {
  cache.set(key, url)
  while (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value as string
    URL.revokeObjectURL(cache.get(oldest)!)
    cache.delete(oldest)
  }
}

/**
 * Play one call. Must be called from the tap. `key` names the call (its log `at`) for the
 * replay cache. `onDone` fires once: when the clip or the fallback speech ends, or on stop.
 */
export function playCall(key: string, lines: string[], onDone: () => void): void {
  stopCall()
  let finished = false
  const done = () => {
    if (finished) return
    finished = true
    onDone()
  }
  const me = { ctrl: new AbortController(), stopped: false, done }
  current = me
  // Once only: a clip that won't play reports it twice (onerror, and play() rejecting), and a
  // second start cancelled the first and marked the call finished while the phone kept talking.
  let fellBack = false
  const fallback = () => {
    if (me.stopped || finished || fellBack) return
    fellBack = true
    if (speechAvailable()) speakLines(lines, done)
    else done()
  }

  const cached = cache.get(key)
  if (!voiceAvailable() || (!cached && getReachability() === 'offline')) return fallback()

  const el = (audio ??= new Audio())
  el.onended = null
  el.onerror = null
  if (cached) {
    el.src = cached
    el.onended = done
    el.onerror = fallback
    el.play().catch(fallback)
    return
  }

  // Unlock both outputs while we still hold the tap.
  el.src = silentUrl()
  el.play().catch(() => {})
  primeSpeech()

  const timer = setTimeout(() => me.ctrl.abort(), VOICE_TIMEOUT_MS)
  fetchVoice(lines, me.ctrl.signal)
    .then((blob) => {
      clearTimeout(timer)
      if (me.stopped) return
      const url = URL.createObjectURL(blob)
      remember(key, url)
      el.pause()
      el.src = url
      el.onended = done
      el.onerror = fallback
      el.play().catch(fallback)
    })
    .catch(() => {
      clearTimeout(timer)
      fallback()
    })
}

export function stopCall(): void {
  if (current) {
    current.stopped = true
    current.ctrl.abort()
    current.done()
    current = null
  }
  if (audio) {
    audio.onended = null
    audio.onerror = null
    audio.pause()
  }
  stopSpeaking()
}
