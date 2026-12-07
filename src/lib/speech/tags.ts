/**
 * Delivery tags for the cloned voices (Eleven v4): `[excited]`, `[deadpan]`, `[laughs]` and so on,
 * written inline in the radio call's lines. ElevenLabs acts them out; everything else (the phone's
 * own voice, the Admin list, the template memory) must never see them. A tag is lowercase inside
 * square brackets, which keeps it apart from the host's speaker mark, `[Kyle] `.
 */
const TAG = /\[[a-z][a-z' -]*\]\s*/g

export function stripTags(line: string): string {
  return line.replace(TAG, '').replace(/\s{2,}/g, ' ').trim()
}
