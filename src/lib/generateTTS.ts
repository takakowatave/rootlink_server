import { getSupabase } from "./supabase.js"
import { speakableHeadword, synthesizeSpeech, type SpeechLang } from "./googleSpeech.js"
import { reserveMonthlySpeechRequest } from "./ttsBudget.js"

const WORD_BUCKET = "word-audio"
const PHRASE_BUCKET = "phrase-audio"

/**
 * headword の mp3 を生成し、Supabase Storage に保存する。
 * 成功時は audioPath（例: "word-audio/agree.mp3"）を返す。
 * 失敗時は null を返す（辞書表示は落とさない）。
 *
 * 2026-09-16 事故対策:
 * - 既にストレージに mp3 があれば再生成せずそのパスを返す（上書き禁止）
 * - 並列で同じ単語が来た場合は同じ Promise を共有する（二重生成防止）
 * - upload は upsert:false（race で通り抜けた側も既存を潰さない）
 */
export async function generateTTS(word: string): Promise<string | null> {
  const storagePath = `${word}.mp3`
  const audioPath = `${WORD_BUCKET}/${storagePath}`

  if (await storageObjectExists(WORD_BUCKET, storagePath)) {
    console.log("TTS SKIP (exists):", audioPath)
    return audioPath
  }

  return withInFlight(audioPath, () =>
    runTTS({
      input: word,
      bucket: WORD_BUCKET,
      storagePath,
      audioPath,
    }),
  )
}

/**
 * example 文の mp3 を生成し phrase-audio bucket に保存する。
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
      bucket: PHRASE_BUCKET,
      storagePath,
      audioPath,
    }),
  )
}

/**
 * 表現カードの 2 つ目以降の例文 (extra_examples / 2 つ目以降の意味の例文) の mp3 を作る。
 * ファイル名は原稿の hash なので、例文を書き換えたら次に押されたときに新しい音声になる。
 * 既存があればスキップ。
 */
export async function generatePhraseExampleTTSByText(
  textHash: string,
  exampleText: string,
): Promise<string | null> {
  const storagePath = `example_${textHash}.mp3`
  const audioPath = `${PHRASE_BUCKET}/${storagePath}`

  return withInFlight(audioPath, () =>
    runTTS({
      input: exampleText,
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
      bucket: WORD_BUCKET,
      storagePath,
      audioPath,
    }),
  )
}

/**
 * Cuppa English 長尺動画用のナレーション mp3 を生成する。
 * word-audio bucket を共有し、ファイル名は `narration_${textHash}.mp3`。
 * textHash は呼び出し側で (声 + 速さ + 原稿) から作る想定。
 * 既存があればスキップ。
 */
export async function generateNarrationTTS(
  textHash: string,
  text: string,
  lang: SpeechLang,
  speed: number,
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
      bucket: WORD_BUCKET,
      storagePath,
      audioPath,
      lang,
      speed,
      allowPauses: true,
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
      input: speakableHeadword(phraseText),
      bucket: PHRASE_BUCKET,
      storagePath,
      audioPath,
    }),
  )
}

type RunTTSArgs = {
  input: string
  bucket: string
  storagePath: string
  audioPath: string
  /** 省略時はイギリス英語。 */
  lang?: SpeechLang
  speed?: number
  /** ナレーションは管理者が聴いて選ぶので、間が残っても一番短いものを返す。学習用の音声では使わない。 */
  allowPauses?: boolean
}

async function runTTS({ input, bucket, storagePath, audioPath, lang, speed, allowPauses }: RunTTSArgs): Promise<string | null> {
  try {
    const { mp3: audioBuffer, pauses, cutEnd } = await synthesizeSpeech({
      text: input,
      lang,
      speed,
      beforeRequest: reserveMonthlySpeechRequest,
    })
    if ((pauses.length > 0 || cutEnd) && !allowPauses) {
      console.error("generateTTS: rejected (unnatural pause or cut end)", audioPath, { pauses, cutEnd })
      return null
    }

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
