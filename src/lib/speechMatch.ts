/**
 * speechMatch.ts
 *
 * gpt-audio は会話モデルなので、原稿を読まずに返事をしたり、語を足したりすることがある。
 * API が返す transcript と原稿を比べ、違う音声を保存しないための判定。
 */

/** 大文字小文字・記号・空白の違いを無視する。日本語も扱うので文字単位で比べる。 */
export function normalizeForMatch(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "")
}

function levenshtein(a: string[], b: string[]): number {
  let prev = b.map((_, i) => i + 1)
  prev.unshift(0)
  for (let i = 1; i <= a.length; i++) {
    const row = [i]
    for (let j = 1; j <= b.length; j++) {
      row.push(
        Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)),
      )
    }
    prev = row
  }
  return prev[b.length]
}

function similarity(a: string, b: string): number {
  const ca = [...a]
  const cb = [...b]
  return 1 - levenshtein(ca, cb) / Math.max(ca.length, cb.length)
}

/** 語数が同じで、違いが OK / okay や colour / color のような表記ゆれ 1 語だけか。 */
function differsOnlyInOneSpelling(script: string, transcript: string): boolean {
  const words = (text: string) => text.split(/\s+/).map(normalizeForMatch).filter(Boolean)
  const a = words(script)
  const b = words(transcript)
  if (a.length !== b.length) return false
  const diff = a.map((w, i) => [w, b[i]] as const).filter(([x, y]) => x !== y)
  return diff.length === 1 && diff[0][0][0] === diff[0][1][0] && similarity(...diff[0]) >= 0.5
}

/**
 * 原稿どおりに読めているか。
 * - 英語だけの原稿: 一致 (表記ゆれ 1 語までは許す)
 * - 数字 (10 → ten) や日本語 (漢字とかな) を含む原稿: transcript の表記が揺れるので少し緩める
 */
export function isFaithfulReading(script: string, transcript: string): boolean {
  const a = normalizeForMatch(script)
  const b = normalizeForMatch(transcript)
  if (!a || !b) return false
  if (a === b) return true
  if (!/[\p{N}\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}]/u.test(a)) {
    return differsOnlyInOneSpelling(script, transcript)
  }
  return similarity(a, b) >= 0.7
}
