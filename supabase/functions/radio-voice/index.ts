// The radio call in Kyle's own voice. Takes the call's text, asks ElevenLabs for speech in
// the cloned voice, and streams the mp3 back. The API key lives only here (a Supabase
// secret), never in the app bundle.
//
// Secrets (`supabase secrets set ...`):
//   ELEVENLABS_API_KEY   required
//   ELEVENLABS_VOICE_ID  required, the cloned voice
//   ELEVENLABS_MODEL_ID  optional, default eleven_multilingual_v2
//
// Missing secrets answer 503, and the app falls back to the phone's own voice, so this can
// ship before the voice is set up. Called with the anon key like pin-verify; a length cap
// bounds what one request can spend.

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

// The longest call (the trip finale) runs about 2,500 characters.
const MAX_CHARS = 6000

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
  const modelId = Deno.env.get('ELEVENLABS_MODEL_ID') || 'eleven_multilingual_v2'

  let text: unknown
  try {
    ;({ text } = await req.json())
  } catch {
    return json({ error: 'Bad request.' }, 400)
  }
  if (typeof text !== 'string' || text.trim() === '' || text.length > MAX_CHARS) {
    return json({ error: 'Bad request.' }, 400)
  }

  // 64 kbps keeps a minute of speech under 500 KB for a phone on one bar.
  const upstream = await fetch(
    `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_64`,
    {
      method: 'POST',
      headers: { 'xi-api-key': apiKey, 'content-type': 'application/json', accept: 'audio/mpeg' },
      body: JSON.stringify({ text, model_id: modelId }),
    },
  ).catch(() => null)

  if (!upstream || !upstream.ok || !upstream.body) {
    const detail = upstream ? (await upstream.text().catch(() => '')).slice(0, 300) : 'unreachable'
    console.error('elevenlabs', upstream?.status, detail)
    return json({ error: 'Voice unavailable.' }, 502)
  }

  return new Response(upstream.body, {
    headers: { ...CORS, 'content-type': 'audio/mpeg', 'cache-control': 'no-store' },
  })
})
