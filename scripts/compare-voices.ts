/**
 * 文の途中で途切れる割合を音声モデルごとに比べる。作り直しはせず、1 回ごとの結果をそのまま数える。
 *   npx tsx scripts/compare-voices.ts <出力フォルダ> [1 文あたりの回数 (既定 5)]
 * .env の OPENAI_API_KEY と ffmpeg が要る。Google は gcloud にログイン済みで API が有効なときだけ試す。
 * DB は書き換えない。音声は全部保存し、判定は compare.json に出す。
 */
import "dotenv/config"
import { execFileSync } from "node:child_process"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { SENTENCE_TTS_INSTRUCTIONS, synthesizeSpeech } from "../src/lib/generateTTS.js"
import { findUnnaturalPauses, type SpeechPause } from "../src/lib/speechPauses.js"

const outDir = process.argv[2]
const runs = Number(process.argv[3] ?? 5)
const apiKey = process.env.OPENAI_API_KEY ?? ""
if (!outDir || !apiKey || !Number.isInteger(runs) || runs < 1 || runs > 10) {
  throw new Error("出力フォルダと OPENAI_API_KEY が必要 (回数は 1〜10)")
}

// 前半 4 つと 7 は、意味のまとまりの途中で切れていた表現。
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

/** family (Neural2 など) のイギリス英語の女声を一覧から選んで使う。 */
function googleVoice(family: string): Engine | null {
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
    const women = voices.filter((v) => v.name.includes(family) && v.ssmlGender === "FEMALE").map((v) => v.name).sort()
    const name = women.find((n) => n.endsWith("-Aoede")) ?? women[0]
    if (!name) throw new Error(`${family} の女声が無い`)
    console.log(`google ${family}: ${name}`)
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
        audioConfig: { audioEncoding: "MP3" },
      }),
    })
    if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 200)}`)
    const { audioContent } = (await res.json()) as { audioContent: string }
    return { mp3: Buffer.from(audioContent, "base64") }
  }
}

const engines: Record<string, Engine | null> = {
  "gpt-audio-1.5": gptAudio,
  "openai-now": speechApi("gpt-4o-mini-tts"),
  "google-chirp3-hd": googleVoice("Chirp3-HD"),
  "google-neural2": googleVoice("Neural2"),
}

type Row = { text: string; run: number; file: string; pauses: SpeechPause[]; faithful?: boolean; transcript?: string }

async function compare(name: string, engine: Engine | null): Promise<{ rows: Row[]; errors: string[] }> {
  const rows: Row[] = []
  const errors: string[] = []
  if (!engine) return { rows, errors: ["使えない (gcloud 未ログイン)"] }
  for (const [i, text] of TEXTS.entries()) {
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
  Object.entries(engines).map(async ([name, engine]) => [name, await compare(name, engine)] as const),
)
await writeFile(join(outDir, "compare.json"), JSON.stringify(Object.fromEntries(entries), null, 2))
for (const [name, { rows, errors }] of entries) {
  const broken = rows.filter((row) => row.pauses.length > 0).length
  const misread = rows.filter((row) => row.faithful === false).length
  console.log(`${name}: ${rows.length}本中 途切れ${broken}本 読み違い${misread}本 失敗${errors.length}件 ${errors[0] ?? ""}`)
}
console.log("done", outDir)
