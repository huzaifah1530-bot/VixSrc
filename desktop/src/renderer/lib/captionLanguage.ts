// Picking the caption track in an episode that best fits a title's default
// captions, with a confidence from 0 to 1, because track names change from
// episode to episode ("English", "English CC", "English [SDH]", "Signs &
// Songs"). Port of iOS's CaptionMatcher:
//   1.0   the exact track name it was picked from
//   0.95  the same name, ignoring case, brackets and punctuation
//   0.7   any track in the language, +0.2 for names that look alike
//   forced / signs-only tracks lose 0.45 unless one was picked, so they never
//   win over full captions at the default threshold; CC / SDH versus plain
//   loses 0.1; commentary or descriptions lose 0.4.

export const CAPTION_LANGUAGES: { name: string; codes: string[] }[] = [
  { name: 'English', codes: ['en', 'eng'] },
  { name: 'Spanish', codes: ['es', 'spa'] },
  { name: 'French', codes: ['fr', 'fre', 'fra'] },
  { name: 'German', codes: ['de', 'ger', 'deu'] },
  { name: 'Italian', codes: ['it', 'ita'] },
  { name: 'Portuguese', codes: ['pt', 'por'] },
  { name: 'Dutch', codes: ['nl', 'dut', 'nld'] },
  { name: 'Polish', codes: ['pl', 'pol'] },
  { name: 'Russian', codes: ['ru', 'rus'] },
  { name: 'Turkish', codes: ['tr', 'tur'] },
  { name: 'Arabic', codes: ['ar', 'ara'] },
  { name: 'Hindi', codes: ['hi', 'hin'] },
  { name: 'Japanese', codes: ['ja', 'jpn'] },
  { name: 'Korean', codes: ['ko', 'kor'] },
  { name: 'Chinese', codes: ['zh', 'chi', 'zho'] },
  { name: 'Indonesian', codes: ['id', 'ind'] },
  { name: 'Thai', codes: ['th', 'tha'] },
  { name: 'Vietnamese', codes: ['vi', 'vie'] }
]

const words = (text: string) => text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
const normalized = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, '')
const FORCED = ['forced', 'signs', 'songs', 'sign']
const SDH = ['sdh', 'cc', 'hearing']
const COMMENTARY = ['commentary', 'description', 'described']
const hasAny = (text: string, needles: string[]) => { const w = words(text); return needles.some(n => w.includes(n)) }

/** The language a track name says it is, if it does. */
export function languageOf(label: string): string | null {
  const w = words(label)
  return CAPTION_LANGUAGES.find(l => w.includes(l.name.toLowerCase()) || l.codes.some(c => w.includes(c)))?.name ?? null
}

export function scoreCaption(label: string, language: string, wantedLabel?: string): number {
  if (wantedLabel && label === wantedLabel) return 1
  if (wantedLabel && normalized(label) === normalized(wantedLabel) && normalized(wantedLabel)) return 0.95
  if (languageOf(label)?.toLowerCase() !== language.toLowerCase()) return 0
  const entry = CAPTION_LANGUAGES.find(l => l.name.toLowerCase() === language.toLowerCase())
  const own = new Set([language.toLowerCase(), ...(entry?.codes ?? [])])
  const tokens = (t: string) => new Set(words(t).filter(x => !own.has(x) && x.length > 1))
  const a = tokens(label), b = tokens(wantedLabel ?? '')
  let score = 0.7
  if (a.size || b.size) {
    const union = new Set([...a, ...b])
    const shared = [...a].filter(x => b.has(x)).length
    score += 0.2 * shared / Math.max(1, union.size)
  } else score += 0.2
  const wanted = wantedLabel ?? ''
  if (hasAny(label, FORCED) !== hasAny(wanted, FORCED)) score -= 0.45
  if (hasAny(label, SDH) !== hasAny(wanted, SDH)) score -= 0.1
  if (hasAny(label, COMMENTARY) && !hasAny(wanted, COMMENTARY)) score -= 0.4
  return Math.min(0.94, Math.max(0.01, score))
}

export interface CaptionMatch { index: number; label: string; confidence: number }

/** The best-scoring track, if it's confident enough. */
export function bestCaption(labels: string[], language: string, wantedLabel: string | undefined, minimum: number): CaptionMatch | null {
  let best: CaptionMatch | null = null
  labels.forEach((label, index) => {
    const confidence = scoreCaption(label, language, wantedLabel)
    if (confidence >= minimum && confidence > 0 && (!best || confidence > best.confidence)) best = { index, label, confidence }
  })
  return best
}
