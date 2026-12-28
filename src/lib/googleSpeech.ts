import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { endsAbruptly, findUnnaturalPauses, runFfmpeg, speechRange, type SpeechPause } from "./speechPauses.js"

/**
 * googleSpeech.ts
 *
 * Google Cloud Text-to-Speech の Chirp 3 HD で読み上げ音声を作る。
 * 2027-01-06 に止まる gpt-4o-mini-tts の後継。声は聴き比べで選んだ Callirrhoe に全言語でそろえる。
 * 同じ文でも作るたびに少し変わり、まれに文の途中で途切れたり、声が消える前に終わったりするので、
 * 毎回検査して、だめなら作り直す。
 */

export type SpeechLang = "en-GB" | "en-US" | "ja-JP"

export const SPEECH_VOICES: Record<SpeechLang, string> = {
  "en-GB": "en-GB-Chirp3-HD-Callirrhoe",
  "en-US": "en-US-Chirp3-HD-Callirrhoe",
  "ja-JP": "ja-JP-Chirp3-HD-Callirrhoe",
}

/** 声の終わりに足す無音。再生の終わりで語尾が詰まって聞こえないようにする。 */
const TAIL_SEC = 0.1

/**
 * 途切れや語尾の切れが見つかったときに試す速さの倍率。
 * 同じ条件だと同じ音声が返ることもあるので、聞き分けられないほど速さを変えて作り直す。
 */
const RATE_STEPS = [1, 0.98, 1.02, 0.96]

/**
 * 作り直しのときに原稿の後ろへ付ける間のタグ。読み上げられず、語尾が切れなくなる
 * (何度作っても切れた4文で、付けると 20 回中 0 回)。
 */
const END_PAUSE_TAG = " [pause short]"

/** 見出しの記号を、声に出せる形に直す。someone/something は or でつなぎ、(number) のような補足は読まない。 */
export function speakableHeadword(phrase: string): string {
  return phrase.replace(/\([^)]*\)/g, " ").replace(/\s*\/\s*/g, " or ").replace(/\s+/g, " ").trim() || phrase
}

type Credentials = { token: string; quotaProject?: string }

let cached: (Credentials & { expiresAt: number }) | null = null

/** Cloud Run ではサービスアカウント、手元では gcloud のログインを使う。鍵ファイルは要らない。 */
async function getCredentials(): Promise<Credentials> {
  if (cached && cached.expiresAt > Date.now()) return cached
  const fetched = process.env.K_SERVICE ? await fromMetadataServer() : await fromGcloud()
  cached = fetched
  return fetched
}

async function fromMetadataServer(): Promise<Credentials & { expiresAt: number }> {
  const res = await fetch(
    "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
    { headers: { "Metadata-Flavor": "Google" } },
  )
  if (!res.ok) throw new Error(`metadata token: ${res.status}`)
  const data = (await res.json()) as { access_token: string; expires_in: number }
  return { token: data.access_token, expiresAt: Date.now() + (data.expires_in - 60) * 1000 }
}

async function fromGcloud(): Promise<Credentials & { expiresAt: number }> {
  const run = promisify(execFile)
  const token = (await run("gcloud", ["auth", "print-access-token"])).stdout.trim()
  const quotaProject = (await run("gcloud", ["config", "get-value", "project"])).stdout.trim()
  // gcloud は期限の近いトークンを返すことがあるので、短めに使い回す。
  return { token, quotaProject, expiresAt: Date.now() + 3 * 60 * 1000 }
}

/** Google の MP3 は声によって 32〜64kbps に落ちるので、無圧縮で受け取って 128kbps の mp3 にする。
 * 声の前に 0.5 秒以上の無音が付くことがあり、押してから鳴るまでが遅くなるので、余分は切る。 */
async function requestSpeech(text: string, lang: SpeechLang, rate: number, endPause: boolean): Promise<{ mp3: Buffer; cutEnd: boolean }> {
  const { token, quotaProject } = await getCredentials()
  const res = await fetch("https://texttospeech.googleapis.com/v1/text:synthesize", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(quotaProject ? { "x-goog-user-project": quotaProject } : {}),
    },
    body: JSON.stringify({
      input: endPause ? { markup: text + END_PAUSE_TAG } : { text },
      voice: { languageCode: lang, name: SPEECH_VOICES[lang] },
      audioConfig: { audioEncoding: "LINEAR16", sampleRateHertz: 24000, speakingRate: rate },
    }),
  })
  if (!res.ok) throw new Error(`Google TTS ${res.status}: ${(await res.text()).slice(0, 300)}`)
  const { audioContent } = (await res.json()) as { audioContent?: string }
  if (!audioContent) throw new Error("Google TTS: empty audio")
  const wav = Buffer.from(audioContent, "base64")
  const [range, cutEnd] = await Promise.all([speechRange(wav), endsAbruptly(wav)])
  const mp3 = await runFfmpeg(
    [
      "-i", "pipe:0", "-ss", range.fromSec.toFixed(3), "-to", range.toSec.toFixed(3),
      "-af", `apad=pad_dur=${TAIL_SEC}`, "-b:a", "128k", "-f", "mp3", "pipe:1",
    ],
    wav,
  )
  return { mp3, cutEnd }
}

export type Speech = { mp3: Buffer; pauses: SpeechPause[]; cutEnd: boolean }

/**
 * 原稿を読み上げる。句読点の無いところで途切れるか、声が消える前に終わっていたら、速さをわずかに変えて作り直す。
 * どれもだめなら、途切れの合計が一番短いものを pauses と cutEnd つきで返す。採用するかは呼び出し側が決める。
 */
export async function synthesizeSpeech({
  text,
  lang = "en-GB",
  speed = 1,
  beforeRequest,
}: {
  text: string
  lang?: SpeechLang
  speed?: number
  /** API を呼ぶ直前に毎回通す。上限に達していたら throw して止める。 */
  beforeRequest?: () => Promise<void>
}): Promise<Speech> {
  // 語尾の切れは、一番短い途切れと同じくらい悪いとみなす。
  const badness = (speech: Speech) => speech.pauses.reduce((sum, p) => sum + p.durationSec, speech.cutEnd ? 0.16 : 0)
  let best: Speech | null = null
  for (const [attempt, step] of RATE_STEPS.entries()) {
    await beforeRequest?.()
    const { mp3, cutEnd } = await requestSpeech(text, lang, Math.min(2, speed * step), attempt > 0 && lang !== "ja-JP")
    // 日本語は助詞のあとの間が自然なので、途切れの検査は英語だけにかける。
    const pauses = lang === "ja-JP" ? [] : await findUnnaturalPauses(text, mp3)
    const speech = { mp3, pauses, cutEnd }
    if (pauses.length === 0 && !cutEnd) return speech
    console.warn("synthesizeSpeech: retry", { text, step, pauses, cutEnd })
    if (!best || badness(speech) < badness(best)) best = speech
  }
  return best!
}
