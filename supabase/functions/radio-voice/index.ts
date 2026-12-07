// The radio call as a two-voice broadcast: a play-by-play announcer, and Kyle (his cloned
// voice) as host and color commentator. Takes the call as segments, each marked with who says
// it, and voices them through ElevenLabs Text to Dialogue, so Kyle answers the announcer as one
// conversation instead of two scripts read apart. Lines carry v4 delivery tags ([excited],
// [deadpan] …), which the model acts out. The API key lives only here (a Supabase secret).
//
// Secrets (`supabase secrets set ...`):
//   ELEVENLABS_API_KEY        required
//   ELEVENLABS_VOICE_ID       required, the play-by-play announcer
//   ELEVENLABS_HOST_VOICE_ID  required for any call Kyle is in: his cloned voice
//   ELEVENLABS_MODEL_ID       optional, default eleven_v4_turbo (tags need v3 or v4)
//
// Missing secrets answer 503, and the app falls back to the phone's own voice, so this can
// ship before the voice is set up. Called with the anon key like pin-verify; a length cap
// bounds what one request can spend.

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

// The longest call (the trip finale) runs about 3,000 characters.
const MAX_CHARS = 8000
// One dialogue request is kept under this; a longer call is cut at speaker turns into parts made
// at once and joined. Each part keeps its own back-and-forth.
const PART_CHARS = 1200

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, 'content-type': 'application/json' },
  })
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS })
  if (req.method !== 'POST') return json({ error: 'Method not allowed.' }, 405)

  const apiKey = Deno.env.get('ELEVENLABS_API_KEY')
  const voiceId = Deno.env.get('ELEVENLABS_VOICE_ID')
  if (!apiKey || !voiceId) return json({ error: 'Voice is not configured.' }, 503)
  const modelId = Deno.env.get('ELEVENLABS_MODEL_ID') || 'eleven_v4_turbo'

  const hostVoiceId = Deno.env.get('ELEVENLABS_HOST_VOICE_ID')

  // { segments: [{ voice: 'pbp' | 'host', text }] }, or { text } for one voice.
  let body: { text?: unknown; segments?: unknown }
  try {
    body = await req.json()
  } catch {
    return json({ error: 'Bad request.' }, 400)
  }
  const raw = Array.isArray(body.segments) ? body.segments : [{ voice: 'pbp', text: body.text }]
  const segments: { voice: 'pbp' | 'host'; text: string }[] = []
  for (const x of raw as { voice?: unknown; text?: unknown }[]) {
    if (typeof x?.text !== 'string' || x.text.trim() === '' || (x.voice !== 'pbp' && x.voice !== 'host')) {
      return json({ error: 'Bad request.' }, 400)
    }
    // One dialogue input per line: the model carries the flow across them, and a long call can
    // be cut between any two lines.
    segments.push({ voice: x.voice, text: x.text })
  }
  const total = segments.reduce((n, x) => n + x.text.length, 0)
  if (segments.length === 0 || total > MAX_CHARS || segments.length > 80) return json({ error: 'Bad request.' }, 400)
  if (segments.some((x) => x.voice === 'host') && !hostVoiceId) return json({ error: 'Host voice is not configured.' }, 503)

  const voiceOf = (v: 'pbp' | 'host') => (v === 'host' ? hostVoiceId! : voiceId)
  const parts: (typeof segments)[] = [[]]
  let size = 0
  for (const x of segments) {
    if (size > 0 && size + x.text.length > PART_CHARS) {
      parts.push([])
      size = 0
    }
    parts[parts.length - 1].push(x)
    size += x.text.length
  }

  // 64 kbps keeps a minute of speech under 500 KB for a phone on one bar. All parts at once;
  // mp3 frames join end to end.
  const clips = await Promise.all(
    parts.map(async (part) => {
      const res = await fetch('https://api.elevenlabs.io/v1/text-to-dialogue?output_format=mp3_44100_64', {
        method: 'POST',
        headers: { 'xi-api-key': apiKey, 'content-type': 'application/json', accept: 'audio/mpeg' },
        body: JSON.stringify({ model_id: modelId, inputs: part.map((x) => ({ text: x.text, voice_id: voiceOf(x.voice) })) }),
      }).catch(() => null)
      if (!res || !res.ok) {
        const detail = res ? (await res.text().catch(() => '')).slice(0, 300) : 'unreachable'
        console.error('elevenlabs', res?.status, detail)
        return null
      }
      return new Uint8Array(await res.arrayBuffer())
    }),
  )
  if (clips.some((x) => !x)) return json({ error: 'Voice unavailable.' }, 502)

  const out = new Uint8Array(clips.reduce((n, x) => n + x!.length, 0))
  let at = 0
  for (const x of clips) {
    out.set(x!, at)
    at += x!.length
  }
  return new Response(out, {
    headers: { ...CORS, 'content-type': 'audio/mpeg', 'cache-control': 'no-store' },
  })
})
