/**
 * 新しいモデルの確認用。OpenAI を約 40 回だけ呼ぶ (数円〜数十円)。DB は書き換えない。
 *   npx tsx scripts/check-new-models.ts <出力フォルダ>
 * .env の OPENAI_API_KEY を使う。音声は旧モデルと並べて保存し、文章は results.json に出す。
 */
import "dotenv/config"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { synthesizeSpeech } from "../src/lib/generateTTS.js"
import { extractEtymologyPartsFromText } from "../src/lib/extractEtymologyPartsFromText.js"
import { generateDerivatives } from "../src/lib/generateDerivatives.js"
import { generateSensesAI } from "../src/lib/generateSensesAI.js"

const outDir = process.argv[2]
const apiKey = process.env.OPENAI_API_KEY
if (!outDir || !apiKey) throw new Error("出力フォルダと OPENAI_API_KEY が必要")

const BRITISH =
  "Speak in a clear, natural British English accent with standard Received Pronunciation. Natural narration pace."

const SPEECH = [
  { id: "1-short-phrase", voice: "coral", input: "Get your skates on!" },
  { id: "2-short-sentence", voice: "coral", input: "I'm absolutely knackered. Fancy a cuppa?" },
  { id: "3-question", voice: "coral", input: "Excuse me, where's the loo?" },
  { id: "4-app-example", voice: "shimmer", input: "She seemed reluctant to answer." },
  { id: "5-app-phrase", voice: "shimmer", input: "put a sock in it" },
  { id: "6-app-word", voice: "shimmer", input: "articulate" },
]

const WORDS = [
  { word: "articulate", raw: "mid 16th century: from Latin articulatus, past participle of articulare ‘divide into joints, utter distinctly’, from articulus ‘small connecting part’ (see article)" },
  { word: "convey", raw: "Middle English (in the sense ‘escort’; compare with convoy): from Old French conveier, from medieval Latin conviare, from con- ‘together’ + Latin via ‘way’" },
  { word: "mundane", raw: "late Middle English (in mundane): from Old French mondain, from late Latin mundanus, from Latin mundus ‘world’. mundane dates from the late 19th century" },
  { word: "reluctant", raw: "early 17th century (in the sense ‘offering opposition’): from Latin reluctant- ‘struggling against’, from the verb reluctari, from re- (expressing intensive force) + luctari ‘to struggle’" },
]

async function legacySpeech(input: string, voice: string): Promise<Buffer | null> {
  const res = await fetch("https://api.openai.com/v1/audio/speech", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gpt-4o-mini-tts", input, voice, instructions: BRITISH, response_format: "mp3" }),
  })
  if (!res.ok) {
    console.error("legacy speech failed", res.status)
    return null
  }
  return Buffer.from(await res.arrayBuffer())
}

await mkdir(outDir, { recursive: true })
const results: Record<string, unknown> = {}

for (const { id, voice, input } of SPEECH) {
  const before = await legacySpeech(input, voice)
  if (before) await writeFile(join(outDir, `${id}-old.mp3`), before)
  const after = await synthesizeSpeech({ apiKey, input, voice, instructions: BRITISH })
  if (after) await writeFile(join(outDir, `${id}-new.mp3`), after)
  results[id] = { old: Boolean(before), new: Boolean(after) }
}

for (const { word, raw } of WORDS) {
  results[word] = {
    parts: await extractEtymologyPartsFromText({ headword: word, rawEtymology: raw }).catch(String),
    derivatives: await generateDerivatives(word).catch(String),
    senses: await generateSensesAI({ word, etymologyHint: raw }).catch(String),
  }
}

await writeFile(join(outDir, "results.json"), JSON.stringify(results, null, 2))
console.log("done", outDir)
