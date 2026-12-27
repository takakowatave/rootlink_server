/**
 * 文の途中で途切れる割合を音声モデルごとに比べる。作り直しはせず、1 回ごとの結果をそのまま数える。
 *   npx tsx scripts/compare-voices.ts <出力フォルダ> [1 文あたりの回数 (既定 5)] [声をカンマ区切り] [文の番号をカンマ区切り]
 * ffmpeg が要る。OpenAI は OPENAI_API_KEY があるとき、Google は gcloud にログイン済みで API が有効なときだけ試す。
 * DB は書き換えない。音声は全部保存し、判定は compare.json に出す。
 */
import "dotenv/config"
import { execFileSync } from "node:child_process"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { SENTENCE_TTS_INSTRUCTIONS, synthesizeSpeech } from "../src/lib/generateTTS.js"
import { findUnnaturalPauses, runFfmpeg, type SpeechPause } from "../src/lib/speechPauses.js"

const outDir = process.argv[2]
const runs = Number(process.argv[3] ?? 5)
const onlyVoices = process.argv[4]?.split(",")
const onlyTexts = process.argv[5]?.split(",").map(Number)
const apiKey = process.env.OPENAI_API_KEY ?? ""
if (!outDir || !Number.isInteger(runs) || runs < 1 || runs > 10) {
  throw new Error("出力フォルダが必要 (回数は 1〜10)")
}

// 今の音声で、意味のまとまりの途中が切れていた表現と例文を中心に選んだ。
const TEXTS = [
  "get out of it",
  "have had enough of something",
  "clear off",
  "unless I'm much mistaken",
  "Sorry for being slow to get back to you.",
  "I can look back on my last relationship and laugh now.",
  "I got told off by the nurses.",
  "We have a fortnightly team meeting on Mondays.",
  "Nothing seems to faze her, even angry customers.",
  "My aunt is always the life and soul of the party.",
  "kick off",
  "do lines",
  "out of the running",
  "come over faint",
  "serves you right",
  "I made a complete prat of myself at the office party.",
  "Companies are reluctant to hire new graduates.",
  "It's easier to visit the city than the other way around.",
  "All the bedrooms in the hotel are en suite.",
  "I'm sorry I lost my temper earlier.",
]

type Take = { mp3: Buffer; faithful?: boolean; transcript?: string }
type Engine = (input: string) => Promise<Take>

const speechApi = (model: string): Engine => async (input) => {
  const res = await fetch("https://api.openai.com/v1/audio/speech", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model, input, voice: "shimmer", instructions: SENTENCE_TTS_INSTRUCTIONS, response_format: "mp3" }),
  })
  if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 200)}`)
  return { mp3: Buffer.from(await res.arrayBuffer()) }
}

const gptAudio: Engine = async (input) => {
  let take: Take | null = null
  await synthesizeSpeech({
    apiKey,
    input,
    voice: "shimmer",
    instructions: SENTENCE_TTS_INSTRUCTIONS,
    maxAttempts: 1,
    onAttempt: ({ mp3, faithful, transcript }) => {
      if (mp3) take = { mp3, faithful, transcript }
    },
  })
  if (!take) throw new Error("音声が返らなかった")
  return take
}

/** 名前に key (Neural2 や Chirp3-HD-Kore) を含むイギリス英語の女声を一覧から選んで使う。 */
function googleVoice(key: string): Engine | null {
  const gcloud = (...args: string[]) =>
    execFileSync("gcloud", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
  let token: string
  let project: string
  try {
    token = gcloud("auth", "print-access-token")
    project = gcloud("config", "get-value", "project")
  } catch {
    return null
  }
  const headers = { Authorization: `Bearer ${token}`, "x-goog-user-project": project, "Content-Type": "application/json" }
  const voiceName = (async () => {
    const res = await fetch("https://texttospeech.googleapis.com/v1/voices?languageCode=en-GB", { headers })
    if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 200)}`)
    const { voices } = (await res.json()) as { voices: { name: string; ssmlGender: string }[] }
    const women = voices.filter((v) => v.name.includes(key) && v.ssmlGender === "FEMALE").map((v) => v.name).sort()
    const name = women[0]
    if (!name) throw new Error(`${key} の女声が無い`)
    console.log(`google ${key}: ${name}`)
    return name
  })()
  voiceName.catch(() => {})
  return async (input) => {
    const name = await voiceName
    const res = await fetch("https://texttospeech.googleapis.com/v1/text:synthesize", {
      method: "POST",
      headers,
      body: JSON.stringify({
        input: { text: input },
        voice: { languageCode: "en-GB", name },
        // Google が返す MP3 は声によって 32kbps まで落ちるので、無圧縮で受け取って自分で変換する。
        audioConfig: { audioEncoding: "LINEAR16" },
      }),
    })
    if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 200)}`)
    const { audioContent } = (await res.json()) as { audioContent: string }
    const wav = Buffer.from(audioContent, "base64")
    return { mp3: await runFfmpeg(["-i", "pipe:0", "-b:a", "128k", "-f", "mp3", "pipe:1"], wav) }
  }
}

const engines: Record<string, Engine | null> = {
  "gpt-audio-1.5": apiKey ? gptAudio : null,
  "openai-now": apiKey ? speechApi("gpt-4o-mini-tts") : null,
  "chirp3-aoede": googleVoice("Chirp3-HD-Aoede"),
  "chirp3-kore": googleVoice("Chirp3-HD-Kore"),
  "chirp3-leda": googleVoice("Chirp3-HD-Leda"),
  neural2: googleVoice("Neural2"),
  studio: googleVoice("Studio"),
}

type Row = { text: string; run: number; file: string; pauses: SpeechPause[]; faithful?: boolean; transcript?: string }

async function compare(name: string, engine: Engine | null): Promise<{ rows: Row[]; errors: string[] }> {
  const rows: Row[] = []
  const errors: string[] = []
  // 同じ入力で毎回同じ音声になるかも見られるよう、全部の回を保存する。
  if (!engine) return { rows, errors: ["使えない (キーが無い、または gcloud に未ログイン)"] }
  for (const [i, text] of TEXTS.entries()) {
    if (onlyTexts && !onlyTexts.includes(i + 1)) continue
    // 1 文ぶんずつ並列。最初の文で全部失敗したモデルは、使えないとみなして止める。
    await Promise.all(
      Array.from({ length: runs }, async (_, r) => {
        const file = `${name}-${i + 1}-${r + 1}.mp3`
        try {
          const { mp3, ...verdict } = await engine(text)
          await writeFile(join(outDir, file), mp3)
          rows.push({ text, run: r + 1, file, pauses: await findUnnaturalPauses(text, mp3), ...verdict })
        } catch (error) {
          errors.push(`${text}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }),
    )
    if (rows.length === 0) break
  }
  return { rows, errors }
}

await mkdir(outDir, { recursive: true })
const entries = await Promise.all(
  Object.entries(engines).filter(([name]) => onlyVoices?.includes(name) ?? true).map(async ([name, engine]) => [name, await compare(name, engine)] as const),
)
await writeFile(join(outDir, "compare.json"), JSON.stringify(Object.fromEntries(entries), null, 2))
for (const [name, { rows, errors }] of entries) {
  const broken = rows.filter((row) => row.pauses.length > 0).length
  const misread = rows.filter((row) => row.faithful === false).length
  console.log(`${name}: ${rows.length}本中 途切れ${broken}本 読み違い${misread}本 失敗${errors.length}件 ${errors[0] ?? ""}`)
}
console.log("done", outDir)
