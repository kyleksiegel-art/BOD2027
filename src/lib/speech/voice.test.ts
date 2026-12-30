// The cloned-voice player: plays the Edge Function's clip when it arrives, otherwise falls
// back to the phone's voice. Node has no <audio>, so a fake element records what it was told.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const speakLines = vi.fn((_lines: string[], onDone: () => void) => onDone())
vi.mock('./speak', () => ({ speakLines, speechAvailable: () => true, stopSpeaking: () => {} }))
let reach: 'online' | 'offline' | 'unknown' = 'online'
vi.mock('@/lib/sync/reachability', () => ({ getReachability: () => reach }))

class FakeAudio {
  static last: FakeAudio
  src = ''
  played: string[] = []
  onended: (() => void) | null = null
  onerror: (() => void) | null = null
  constructor() {
    FakeAudio.last = this
  }
  play() {
    this.played.push(this.src)
    return Promise.resolve()
  }
  pause() {}
}

const flush = () => new Promise((r) => setTimeout(r, 0))

beforeEach(() => {
  vi.resetModules()
  speakLines.mockClear()
  reach = 'online'
  vi.stubGlobal('window', globalThis)
  vi.stubGlobal('Audio', FakeAudio)
  vi.stubGlobal('SpeechSynthesisUtterance', class { volume = 1; constructor(public text: string) {} })
  vi.stubGlobal('speechSynthesis', { speak() {}, cancel() {} })
  let n = 0
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => `blob:${++n}`, revokeObjectURL() {} }))
})
afterEach(() => vi.unstubAllGlobals())

describe('voiceSegments', () => {
  it("adds a pause between the announcer's own lines only", async () => {
    const { voiceSegments } = await import('./voice')
    const lines = ['[warm] One.', '[dry] Two.', '[long pause] Three.', '[Kyle] [laughs] Four.', 'Five.', 'Six.']
    expect(voiceSegments(lines).map((s) => s.text)).toEqual([
      '[warm] One.',
      '[pause] [dry] Two.',
      '[long pause] Three.',
      '[laughs] Four.',
      'Five.',
      '[pause] Six.',
    ])
  })
})

describe('playCall', () => {
  it('plays the clip from the Edge Function, unlocking with silence first', async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response(new Blob(['mp3']), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const { playCall } = await import('./voice')
    const done = vi.fn()
    playCall('a', ['Through 9.', '[Kyle] Chris leads by 2.'], done)
    await flush()
    await flush()
    const el = FakeAudio.last
    expect(el.played).toHaveLength(2) // the silent unlock, then the clip
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body as string).segments).toEqual([
      { voice: 'pbp', text: 'Through 9.' },
      { voice: 'host', text: 'Chris leads by 2.' },
    ])
    expect(speakLines).not.toHaveBeenCalled()
    el.onended?.()
    expect(done).toHaveBeenCalledOnce()
  })

  it('falls back to the phone voice when the function refuses', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 503 })))
    const { playCall } = await import('./voice')
    const done = vi.fn()
    playCall('a', ['Through 9.'], done)
    await flush()
    await flush()
    expect(speakLines).toHaveBeenCalledOnce()
    expect(done).toHaveBeenCalledOnce()
  })

  it('a clip that will not play starts the phone voice once, not twice', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Blob(['mp3']))))
    const { playCall } = await import('./voice')
    speakLines.mockImplementationOnce(() => {}) // still talking
    playCall('a', ['Through 9.'], vi.fn())
    FakeAudio.last.play = () => Promise.reject(new Error('NotSupported'))
    await flush()
    await flush()
    FakeAudio.last.onerror?.()
    expect(speakLines).toHaveBeenCalledOnce()
  })

  it('offline, speaks at once without asking the network', async () => {
    reach = 'offline'
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const { playCall } = await import('./voice')
    playCall('a', ['Through 9.'], () => {})
    expect(fetchMock).not.toHaveBeenCalled()
    expect(speakLines).toHaveBeenCalledOnce()
  })

  it('a replay of a call heard this session reuses its clip', async () => {
    const fetchMock = vi.fn(async () => new Response(new Blob(['mp3']), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const { playCall } = await import('./voice')
    playCall('a', ['Through 9.'], () => {})
    await flush()
    await flush()
    reach = 'offline'
    playCall('a', ['Through 9.'], () => {})
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(speakLines).not.toHaveBeenCalled()
  })

  it('stop ends the call and a late clip never plays', async () => {
    let resolve!: (r: Response) => void
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((r) => (resolve = r))))
    const { playCall, stopCall } = await import('./voice')
    const done = vi.fn()
    playCall('a', ['Through 9.'], done)
    stopCall()
    expect(done).toHaveBeenCalledOnce()
    resolve(new Response(new Blob(['mp3']), { status: 200 }))
    await flush()
    await flush()
    expect(FakeAudio.last.played).toHaveLength(1) // only the silent unlock
    expect(speakLines).not.toHaveBeenCalled()
  })
})
