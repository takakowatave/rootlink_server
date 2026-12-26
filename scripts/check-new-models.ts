/**
 * 新しいモデルの確認用。OpenAI を最大 60 回ほど呼ぶ (数十円まで)。DB は書き換えない。
 *   npx tsx scripts/check-new-models.ts <出力フォルダ>
 * .env の OPENAI_API_KEY を使う。ffmpeg が要る。
 * 音声は旧モデルと並べて、不合格の分も含めて保存する。判定と文章は results.json に出す。
 */
import "dotenv/config"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { SENTENCE_TTS_INSTRUCTIONS, synthesizeSpeech } from "../src/lib/generateTTS.js"
import { findUnnaturalPauses } from "../src/lib/speechPauses.js"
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
  { id: "7-slow-reply", voice: "shimmer", input: "Sorry for being slow to get back to you." },
  { id: "8-long", voice: "coral", input: "Everyone needs to do their bit to keep the office tidy." },
  { id: "9-look-back", voice: "shimmer", input: "I can look back on my last relationship and laugh now." },
  { id: "10-hire", voice: "shimmer", input: "Companies are reluctant to hire new graduates." },
  { id: "11-told-off", voice: "coral", input: "I got told off by the nurses." },
  { id: "12-visit", voice: "coral", input: "It's easier to visit the city than the other way around." },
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
  const attempts: unknown[] = []
  const after = await synthesizeSpeech({
    apiKey,
    input,
    voice,
    instructions: SENTENCE_TTS_INSTRUCTIONS,
    onAttempt: async ({ attempt, mp3, ...verdict }) => {
      attempts.push({ attempt, ...verdict })
      if (mp3) await writeFile(join(outDir, `${id}-new-try${attempt}.mp3`), mp3)
    },
  })
  results[id] = {
    input,
    oldPauses: before ? await findUnnaturalPauses(input, before) : null,
    newPassed: Boolean(after),
    attempts,
  }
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
