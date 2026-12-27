import { spawn } from "node:child_process"

/**
 * speechPauses.ts
 *
 * 句読点の無いところで声が途切れた音声を見つける。
 * mp3 を ffmpeg で PCM に戻し、10ms ごとの音量から無音区間を拾い、
 * 句読点のあるべき位置の近くにあるものだけを自然な間として許す。
 */

const SAMPLE_RATE = 16000
const FRAME = SAMPLE_RATE / 100

/** 発話の最大音量からこれだけ小さければ無音とみなす。 */
const SILENCE_DB = -35
/**
 * 声が本当に止まったところは、最大音量からこの程度までは必ず下がる (実測で -60〜-75dB)。
 * fifth の th や scrape の p のような弱い子音は -40〜-50dB で止まるので、ここで見分ける。
 */
const DEEP_SILENCE_DB = -55
/** これより短い無音は子音の閉鎖 (quick kip の k など、実測で 0.13〜0.14 秒) で自然に出るので見ない。 */
const MIN_PAUSE_SEC = 0.16
/** 句読点の位置 (文字数の割合) と無音の位置 (時間の割合) のずれの許容幅。 */
const PUNCTUATION_TOLERANCE = 0.2

export type SpeechPause = { startSec: number; durationSec: number }

export async function runFfmpeg(args: string[], input: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", ...args])
    const out: Buffer[] = []
    let err = ""
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk))
    child.stderr.on("data", (chunk: Buffer) => { err += chunk.toString() })
    child.on("error", reject)
    child.on("close", (code) => {
      if (code === 0) resolve(Buffer.concat(out))
      else reject(new Error(`ffmpeg exited ${code}: ${err}`))
    })
    child.stdin.on("error", () => {})
    child.stdin.end(input)
  })
}

/** 先頭と末尾の無音を除いた、発話の途中の無音区間と発話の範囲。 */
export function findPauses(pcm: Buffer): { pauses: SpeechPause[]; startSec: number; endSec: number } {
  const frames: number[] = []
  for (let i = 0; i + FRAME * 2 <= pcm.length; i += FRAME * 2) {
    let sum = 0
    for (let j = 0; j < FRAME; j++) sum += pcm.readInt16LE(i + j * 2) ** 2
    frames.push(Math.sqrt(sum / FRAME))
  }
  const peak = Math.max(0, ...frames)
  const threshold = peak * 10 ** (SILENCE_DB / 20)
  const deepThreshold = peak * 10 ** (DEEP_SILENCE_DB / 20)
  const loud = frames.map((rms) => rms > threshold)
  const first = loud.indexOf(true)
  const last = loud.lastIndexOf(true)
  const pauses: SpeechPause[] = []
  if (first < 0) return { pauses, startSec: 0, endSec: 0 }
  let quietFrom = -1
  for (let i = first; i <= last; i++) {
    if (!loud[i]) {
      if (quietFrom < 0) quietFrom = i
    } else if (quietFrom >= 0) {
      const durationSec = (i - quietFrom) / 100
      const stopped = frames.slice(quietFrom, i).some((rms) => rms <= deepThreshold)
      if (durationSec >= MIN_PAUSE_SEC && stopped) pauses.push({ startSec: quietFrom / 100, durationSec })
      quietFrom = -1
    }
  }
  return { pauses, startSec: first / 100, endSec: (last + 1) / 100 }
}

/** 文中の句読点の位置を 0〜1 の割合で返す。末尾の句読点は含まない。 */
export function punctuationPositions(script: string): number[] {
  const text = script.trim()
  const total = text.replace(/[^\p{L}\p{N}]/gu, "").length
  const positions: number[] = []
  for (const match of text.matchAll(/[,;:.!?…—–、。！？]+["'”’)]*(?=\s|\p{L}|$)|\s-\s/gu)) {
    const before = text.slice(0, match.index).replace(/[^\p{L}\p{N}]/gu, "").length
    if (before > 0 && before < total) positions.push(before / total)
  }
  return positions
}

/** 句読点の無いところにある無音。空なら合格。 */
export async function findUnnaturalPauses(script: string, mp3: Buffer): Promise<SpeechPause[]> {
  const pcm = await runFfmpeg(
    ["-i", "pipe:0", "-ac", "1", "-ar", String(SAMPLE_RATE), "-f", "s16le", "pipe:1"],
    mp3,
  )
  const { pauses, startSec, endSec } = findPauses(pcm)
  const spoken = endSec - startSec - pauses.reduce((sum, p) => sum + p.durationSec, 0)
  const allowed = punctuationPositions(script)
  let silentSoFar = 0
  return pauses.filter((pause) => {
    const position = (pause.startSec - startSec - silentSoFar) / spoken
    silentSoFar += pause.durationSec
    return !allowed.some((p) => Math.abs(p - position) <= PUNCTUATION_TOLERANCE)
  })
}
