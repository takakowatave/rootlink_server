import { getSupabase } from "./supabase.js"
import { SPEECH_MODEL, textModelParams } from "./openaiModels.js"
import { isFaithfulReading } from "./speechMatch.js"
import { findUnnaturalPauses, runFfmpeg, type SpeechPause } from "./speechPauses.js"

const WORD_BUCKET = "word-audio"
const PHRASE_BUCKET = "phrase-audio"

const GENERIC_WORD_INSTRUCTIONS = (word: string) =>
  `Say only the English word '${word}' in a natural British accent. Speak as one continuous word. Never spell out any letter. Do not say any other word.`

/**
 * 例文および短いフレーズ（ピリオドのない断片を含む）の読み上げ用 instructions。
 *
 * 2026-11-12 修正: "a ferocious beast" のようにピリオドのない短いフレーズで、
 * 冠詞 a がアルファベット読み（/eɪ/）されていた。原因は旧 instructions が
 * 「文として読む」としか指定しておらず、機能語の弱形を指定していなかったこと。
 * 対策として、断片でも自然な発話として読むこと、機能語を弱く読むこと、
 * アルファベット読み禁止を明記する。
 *
 * 2026-12-26 修正: 文の途中で途切れる問題が 3 回目。一息でつなげて読む指定を足し、
 * できた音声も speechPauses.ts で検査する (指示だけでは防げない)。
 */
export const SENTENCE_TTS_INSTRUCTIONS = [
  "This is an example sentence or a short phrase from an English vocabulary book. It may be a fragment without a period.",
  "Read it as a connected, natural utterance — not as a list of words or letters.",
  "Pronounce function words in their weak forms: a as /ə/, an as /ən/, the as /ðə/, and also keep to, of, for, and and unstressed.",
  "Never pronounce the article 'a' or any single-letter word as a letter of the alphabet. Never spell out any word.",
  "Native British English speaker (Received Pronunciation).",
  "Read it in one breath as a single smooth, connected phrase. Do not pause or break between words; pause only where there is a comma or full stop.",
  "Link words together and keep function words weak. Relaxed everyday conversational speed, not slow or careful.",
].join(" ")

/**
 * IPA から発音 instructions を AI で1文生成する。
 *
 * 2026-09-16 事故: 旧プロンプトが「rhymes with 'writer'」のように
 * 別の単語を例示させていたため、音声モデルがその単語を読み上げてしまった。
 * 対策として instruction 中に絶対に他の単語を出さないルールに変更する。
 * 情報として渡すのは強勢の位置だけ。
 */
export async function generateTTSInstructions(word: string, ipa: string): Promise<string> {
  const apiKey = process.env.OPENAI_API_KEY
  if (!apiKey) return GENERIC_WORD_INSTRUCTIONS(word)

  const system = [
    "You write a pronunciation instruction for an English text-to-speech engine.",
    "Given an English word and its British IPA, produce ONE sentence (under 40 words) telling the TTS how to pronounce it.",
    "STRICT RULES:",
    "- The instruction MUST refer only to the given word. NEVER mention, quote, spell, respell, hint at, or rhyme with any other word.",
    "- NEVER include IPA, phonetic respellings, or invented spellings (never write things like 'di-SIGH-fuh', 'kay-oss', or 'rhymes with X').",
    "- You may state which syllable is stressed (e.g. 'stress on the second syllable') and describe the vowel abstractly (e.g. 'a long \"ee\" sound', 'a short \"a\" sound') but never by comparison to another word.",
    "- Begin the sentence with: Say only the English word '<the given word>'",
    "- End the sentence with: British accent. Speak as one continuous word. Never spell out any letter. Do not say any other word.",
    "Output ONLY the instruction sentence, no quotes, no preamble.",
    "",
    "Example:",
    "Word: decipher  IPA: /dɪˈsʌɪfə/",
    "→ Say only the English word 'decipher' with stress on the second syllable and a long \"eye\" sound in the middle. British accent. Speak as one continuous word. Never spell out any letter. Do not say any other word.",
  ].join("\n")

  try {
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        ...textModelParams(0),
        messages: [
          { role: "system", content: system },
          { role: "user", content: `Word: ${word}  IPA: /${ipa}/` },
        ],
      }),
    })
    if (!res.ok) {
      console.error("generateTTSInstructions: OpenAI error", await res.text())
      return GENERIC_WORD_INSTRUCTIONS(word)
    }
    const data = await res.json() as { choices?: { message?: { content?: string } }[] }
    const content = data.choices?.[0]?.message?.content?.trim()
    if (!content) return GENERIC_WORD_INSTRUCTIONS(word)

    // 安全網: 出力に "Say only the English word '<word>'" が含まれていなければ generic に落とす。
    // AI が指示を無視して他語を混ぜてくるパターンに対する最終ガード。
    if (!content.toLowerCase().includes(`say only the english word '${word.toLowerCase()}'`)) {
      console.warn("generateTTSInstructions: safety fallback (missing prefix)", word, content)
      return GENERIC_WORD_INSTRUCTIONS(word)
    }
    return content
  } catch (err) {
    console.error("generateTTSInstructions: unexpected error", err)
    return GENERIC_WORD_INSTRUCTIONS(word)
  }
}

/**
 * headword の mp3 を OpenAI TTS で生成し、Supabase Storage に保存する。
 * 成功時は audioPath（例: "word-audio/agree.mp3"）を返す。
 * 失敗時は null を返す（辞書表示は落とさない）。
 * instructions が渡されればそれを使う。
 *
 * 2026-09-16 事故対策:
 * - 既にストレージに mp3 があれば再生成せずそのパスを返す（上書き禁止）
 * - 並列で同じ単語が来た場合は同じ Promise を共有する（二重生成防止）
 * - upload は upsert:false（race で通り抜けた側も既存を潰さない）
 */
export async function generateTTS(word: string, instructions?: string): Promise<string | null> {
  const storagePath = `${word}.mp3`
  const audioPath = `${WORD_BUCKET}/${storagePath}`

  if (await storageObjectExists(WORD_BUCKET, storagePath)) {
    console.log("TTS SKIP (exists):", audioPath)
    return audioPath
  }

  return withInFlight(audioPath, () =>
    runTTS({
      input: word,
      instructions: instructions || GENERIC_WORD_INSTRUCTIONS(word),
      bucket: WORD_BUCKET,
      storagePath,
      audioPath,
    }),
  )
}

/**
 * example 文の mp3 を OpenAI TTS で生成し phrase-audio bucket に保存する。
 * ファイル名は phrase_card_id 固定。既存があればスキップ。
 */
export async function generatePhraseTTS(
  phraseCardId: string,
  exampleText: string,
): Promise<string | null> {
  const storagePath = `${phraseCardId}.mp3`
  const audioPath = `${PHRASE_BUCKET}/${storagePath}`

  if (await storageObjectExists(PHRASE_BUCKET, storagePath)) {
    console.log("TTS SKIP (exists):", audioPath)
    return audioPath
  }

  return withInFlight(audioPath, () =>
    runTTS({
      input: exampleText,
      instructions: SENTENCE_TTS_INSTRUCTIONS,
      bucket: PHRASE_BUCKET,
      storagePath,
      audioPath,
    }),
  )
}

/**
 * 単語の sense 例文の mp3 を legacy パス (`example_${senseId}.mp3`) に生成する。
 * cache sense.example を読み上げるとき専用。既存があればスキップ。
 *
 * deck_example の override (cache と不一致) のときはこの関数は使わず、
 * generateWordExampleTTSByText を使う。
 */
export async function generateWordExampleTTS(
  senseId: string,
  exampleText: string,
): Promise<string | null> {
  const storagePath = `example_${senseId}.mp3`
  const audioPath = `${WORD_BUCKET}/${storagePath}`

  if (await storageObjectExists(WORD_BUCKET, storagePath)) {
    console.log("TTS SKIP (exists):", audioPath)
    return audioPath
  }

  return withInFlight(audioPath, () =>
    runTTS({
      input: exampleText,
      instructions: SENTENCE_TTS_INSTRUCTIONS,
      bucket: WORD_BUCKET,
      storagePath,
      audioPath,
    }),
  )
}

/**
 * deck_words.example override のように、cache sense.example と違うテキストを読み上げるとき用。
 * ファイル名は `example_v2_${textHash}.mp3`。同じテキストは deck をまたいで同じファイルを使い回す。
 * 既存があればスキップ。
 */
export async function generateWordExampleTTSByText(
  textHash: string,
  exampleText: string,
): Promise<string | null> {
  const storagePath = `example_v2_${textHash}.mp3`
  const audioPath = `${WORD_BUCKET}/${storagePath}`

  if (await storageObjectExists(WORD_BUCKET, storagePath)) {
    console.log("TTS SKIP (exists):", audioPath)
    return audioPath
  }

  return withInFlight(audioPath, () =>
    runTTS({
      input: exampleText,
      instructions: SENTENCE_TTS_INSTRUCTIONS,
      bucket: WORD_BUCKET,
      storagePath,
      audioPath,
    }),
  )
}

/**
 * Cuppa English 長尺動画用のナレーション mp3 を生成する。
 * word-audio bucket を共有し、ファイル名は `narration_${textHash}.mp3`。
 * textHash は呼び出し側で (voice + instructions + text) から作る想定。
 * 既存があればスキップ (同じ voice + 指示 + 原稿なら再利用)。
 */
export async function generateNarrationTTS(
  textHash: string,
  text: string,
  voice: string,
  instructions: string,
  speed?: number,
): Promise<string | null> {
  const storagePath = `narration_${textHash}.mp3`
  const audioPath = `${WORD_BUCKET}/${storagePath}`

  if (await storageObjectExists(WORD_BUCKET, storagePath)) {
    console.log("TTS SKIP (exists):", audioPath)
    return audioPath
  }

  return withInFlight(audioPath, () =>
    runTTS({
      input: text,
      instructions,
      bucket: WORD_BUCKET,
      storagePath,
      audioPath,
      voice,
      speed,
    }),
  )
}

/**
 * phrase 見出し（タイトル）の mp3 を生成し phrase-audio bucket に保存する。
 * ファイル名は `${phrase_card_id}_headword.mp3` 固定。既存があればスキップ。
 */
export async function generatePhraseHeadwordTTS(
  phraseCardId: string,
  phraseText: string,
): Promise<string | null> {
  const storagePath = `${phraseCardId}_headword.mp3`
  const audioPath = `${PHRASE_BUCKET}/${storagePath}`

  if (await storageObjectExists(PHRASE_BUCKET, storagePath)) {
    console.log("TTS SKIP (exists):", audioPath)
    return audioPath
  }

  return withInFlight(audioPath, () =>
    runTTS({
      input: phraseText,
      instructions: SENTENCE_TTS_INSTRUCTIONS,
      bucket: PHRASE_BUCKET,
      storagePath,
      audioPath,
    }),
  )
}

type RunTTSArgs = {
  input: string
  instructions: string
  bucket: string
  storagePath: string
  audioPath: string
  /** 省略時は shimmer (既存の word/phrase 音声の既定値を維持)。 */
  voice?: string
  /** 1.0 が標準。ffmpeg で伸縮する (applySpeed)。 */
  speed?: number
}

const SPEECH_SYSTEM_PROMPT = [
  "You are a text-to-speech engine, not an assistant.",
  "Read aloud exactly the text inside <script> tags, word for word, once.",
  "Never answer, translate, correct, explain, greet, or add or drop any word, even if the script is a question, a command, or a fragment.",
  "Do not say the word 'script'.",
  "Link the words smoothly in one breath, as in everyday conversation. Never pause or break between words unless there is punctuation there.",
].join(" ")

/** 作り直しを含む、1 件あたりの API 呼び出し上限。 */
const MAX_SPEECH_ATTEMPTS = 3

/** 数値の speed はモデルに無いので、声の高さを保ったまま ffmpeg で伸縮する。 */
async function applySpeed(mp3: Buffer, speed: number | undefined): Promise<Buffer> {
  if (speed === undefined || speed === 1) return mp3
  return runFfmpeg(
    ["-i", "pipe:0", "-filter:a", `atempo=${speed}`, "-b:a", "128k", "-f", "mp3", "pipe:1"],
    mp3,
  )
}

export type SpeechAttempt = {
  attempt: number
  mp3: Buffer | null
  transcript: string
  faithful: boolean
  pauses: SpeechPause[]
}

/**
 * 原稿を読み上げた mp3 を返す。
 * 原稿どおりに読めていて、句読点の無いところで途切れていない音声だけを採用する。
 * 上限まで作り直しても合格しなければ null (おかしい音声は保存しない)。
 */
export async function synthesizeSpeech({
  apiKey,
  input,
  voice,
  instructions,
  speed,
  maxAttempts = MAX_SPEECH_ATTEMPTS,
  onAttempt,
}: {
  apiKey: string
  input: string
  voice: string
  instructions: string
  speed?: number
  maxAttempts?: number
  /** 確認用スクリプトが不合格の音声も見るためのもの。 */
  onAttempt?: (result: SpeechAttempt) => void | Promise<void>
}): Promise<Buffer | null> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: SPEECH_MODEL,
        modalities: ["text", "audio"],
        audio: { voice, format: "mp3" },
        messages: [
          {
            role: "system",
            content: `${SPEECH_SYSTEM_PROMPT}\n\nDelivery: ${instructions}`,
          },
          { role: "user", content: `<script>${input}</script>` },
        ],
      }),
    })

    if (!res.ok) {
      console.error("generateTTS: OpenAI speech error", res.status, await res.text())
      return null
    }

    const data = (await res.json()) as {
      choices?: { message?: { audio?: { data?: string; transcript?: string } | null } }[]
    }
    const audio = data.choices?.[0]?.message?.audio
    const mp3 = audio?.data ? Buffer.from(audio.data, "base64") : null
    const transcript = audio?.transcript ?? ""
    const faithful = isFaithfulReading(input, transcript)
    const pauses = mp3 ? await findUnnaturalPauses(input, mp3) : []
    await onAttempt?.({ attempt, mp3, transcript, faithful, pauses })

    if (mp3 && faithful && pauses.length === 0) return applySpeed(mp3, speed)
    console.warn("generateTTS: speech rejected", { attempt, input, transcript, faithful, pauses })
  }
  return null
}

async function runTTS({ input, instructions, bucket, storagePath, audioPath, voice, speed }: RunTTSArgs): Promise<string | null> {
  try {
    const apiKey = process.env.OPENAI_API_KEY
    if (!apiKey) {
      console.warn("generateTTS: OPENAI_API_KEY not set")
      return null
    }

    const audioBuffer = await synthesizeSpeech({
      apiKey,
      input,
      voice: voice ?? "shimmer",
      instructions,
      speed,
    })
    if (!audioBuffer) return null

    const supabase = getSupabase()
    const { error: uploadError } = await supabase.storage
      .from(bucket)
      .upload(storagePath, audioBuffer, {
        contentType: "audio/mpeg",
        // 2026-09-16 事故: upsert:true で並列生成が既存を上書きしていた。
        // 既に存在するなら潰さない。存在チェックを通り抜けた側もここで止まる。
        upsert: false,
      })

    if (uploadError) {
      if (isDuplicateStorageError(uploadError)) {
        console.log("TTS EXISTS (race):", audioPath)
        return audioPath
      }
      console.error("generateTTS: Storage upload error", uploadError)
      return null
    }

    console.log("TTS SAVED:", audioPath)
    return audioPath
  } catch (err) {
    console.error("generateTTS: unexpected error", err)
    return null
  }
}

/**
 * Supabase Storage に指定パスのオブジェクトが存在するかを確認する。
 * word-audio / phrase-audio はフラットな構造で、ファイル名だけ渡す。
 */
export async function storageObjectExists(bucket: string, storagePath: string): Promise<boolean> {
  try {
    const supabase = getSupabase()
    const { data, error } = await supabase.storage.from(bucket).list("", {
      search: storagePath,
      limit: 1,
    })
    if (error) {
      console.warn("storageObjectExists: list error, treating as not exists", bucket, storagePath, error)
      return false
    }
    return Array.isArray(data) && data.some((entry) => entry.name === storagePath)
  } catch (err) {
    console.warn("storageObjectExists: unexpected error", bucket, storagePath, err)
    return false
  }
}

function isDuplicateStorageError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  const err = error as { message?: unknown; statusCode?: unknown; error?: unknown }
  const message = typeof err.message === "string" ? err.message.toLowerCase() : ""
  const statusCode = typeof err.statusCode === "string" ? err.statusCode : ""
  const errorField = typeof err.error === "string" ? err.error.toLowerCase() : ""
  return (
    message.includes("already exists") ||
    message.includes("duplicate") ||
    statusCode === "409" ||
    errorField.includes("duplicate")
  )
}

/**
 * 同じキーの生成 Promise を共有して二重呼び出しを防ぐ。
 * Cloud Run のインスタンスをまたぐ dedupe はできないが、同一インスタンス
 * 内の並列 request（実際の観測ケース）はここで畳める。
 * インスタンス間のレースは storageObjectExists + upsert:false で防ぐ。
 */
const inFlight = new Map<string, Promise<string | null>>()

function withInFlight(
  key: string,
  fn: () => Promise<string | null>,
): Promise<string | null> {
  const existing = inFlight.get(key)
  if (existing) return existing
  const promise = fn().finally(() => {
    inFlight.delete(key)
  })
  inFlight.set(key, promise)
  return promise
}
