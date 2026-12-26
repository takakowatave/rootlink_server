/**
 * openaiModels.ts
 *
 * OpenAI のモデル名をここに集約する。
 * 2027-01-06 に gpt-4o-mini-tts / tts-1、2027-01-14 に gpt-4o / gpt-4.1 系が停止する。
 * https://developers.openai.com/api/docs/deprecations
 */

const DEFAULT_TEXT_MODEL = "gpt-6-luna"

/** 停止するモデル (日付つきスナップショットを含む)。環境変数に残っていても使わない。 */
const RETIRED_TEXT_MODEL = /^(gpt-3\.5|gpt-4|gpt-5(-(mini|nano|pro|\d{4}-).*)?$|o[134](-|$))/

export function resolveTextModel(
  configured: string | undefined = process.env.OPENAI_TEXT_MODEL ?? process.env.OPENAI_MODEL,
): string {
  const model = configured?.trim()
  if (!model || RETIRED_TEXT_MODEL.test(model)) return DEFAULT_TEXT_MODEL
  return model
}

/**
 * chat completions の body に展開する共通パラメータ。
 * GPT-6 系は reasoning_effort が既定 (medium) のままだと temperature を拒否するので、必ず none を付ける。
 */
export function textModelParams(temperature: number): {
  model: string
  temperature: number
  reasoning_effort: "none"
} {
  return { model: resolveTextModel(), temperature, reasoning_effort: "none" }
}

/** 音声つきで返せる chat completions 用モデル。 */
export const SPEECH_MODEL = "gpt-audio-1.5"
