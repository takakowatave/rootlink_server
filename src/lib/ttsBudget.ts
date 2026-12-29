import { createHash } from "node:crypto"
import { getSupabase } from "./supabase.js"

/**
 * ttsBudget.ts
 *
 * 音声 TTS (Google) の暴走防止ゲート。
 * 日次 call 数カウンタ、「同じテキストで失敗したら一定時間叩かない」、
 * 全経路共通の月次リクエスト上限の 3 本立て。
 *
 * なぜ必要か:
 * - deck_words.example の override が dictionary_cache と不整合で、ユーザー再生のたびに
 *   新 hash パスで TTS が走る可能性がある
 * - 公式デッキで override がある deck_word は ~5,000 件以上。全部が 1 日で叩かれる最悪ケースを塞ぐ
 * - Google TTS は無料枠 (Chirp 3 HD は月 100 万字) を超えると従量課金なので、Oxford 用の oxfordGuard と同じ思想で封じる
 *
 * やらないこと:
 * - 認証ユーザー単位の quota (今回は global cap)
 * - 複数 Cloud Run instance 間の race 完全防止 (bump が atomic なので課金は正しくカウントされるが、
 *   閾値ちょうどを超える瞬間に 1-2 件は余分に走りうる)
 */

/** TTS 本体を呼ぶ前に通すゲートが面倒を見るテキスト種別。 */
export type TtsBudgetKind = "word_example" | "narration"

/**
 * 1 日あたりの音声生成の上限。
 * - word_example: ユーザー再生起点なので 1,500/day
 * - narration: 管理者手動運用、1 動画 100〜200 行想定なので 500/day
 */
export const TTS_DAILY_LIMITS: Record<TtsBudgetKind, number> = {
  word_example: 1500,
  narration: 500,
}

/** 作り直しも含めた、Google への月間リクエスト上限。1 件平均 50 字として無料枠の半分ほど。 */
const MONTHLY_SPEECH_REQUEST_LIMIT = 10_000

/** 失敗した hash を再試行してよくなるまでの待機時間。 */
const FAILURE_COOLDOWN_HOURS = 6

/** sha256(trim(text)) の先頭 32 hex 文字 = 128bit。dedup には十分。 */
export function hashExampleText(text: string): string {
  return createHash("sha256").update(text.trim()).digest("hex").slice(0, 32)
}

/** JST 基準の YYYY-MM-DD。dailyNewWordQuota と揃える。 */
function currentPeriodDateJst(): string {
  const now = new Date()
  const jst = new Date(now.getTime() + 9 * 60 * 60 * 1000)
  return jst.toISOString().slice(0, 10)
}

export type BudgetDecision =
  | { ok: true }
  | { ok: false; reason: "DAILY_BUDGET_EXCEEDED" | "RECENT_FAILURE" }

/**
 * TTS を走らせて良いかを判定する。
 * - 失敗 cooldown に該当 → RECENT_FAILURE
 * - 日次上限を超えた → DAILY_BUDGET_EXCEEDED
 * - OK なら counter を +1 して true
 *
 * 「ファイルが既に Storage にある」ケースは呼び出し側で先に判定し、ここは呼ばない。
 */
export async function reserveTtsCall(
  kind: TtsBudgetKind,
  textHash: string,
): Promise<BudgetDecision> {
  if (await isInFailureCooldown(textHash)) {
    return { ok: false, reason: "RECENT_FAILURE" }
  }

  const limit = TTS_DAILY_LIMITS[kind]
  const supabase = getSupabase()
  try {
    const { data, error } = await supabase.rpc("bump_tts_counter", {
      p_date: currentPeriodDateJst(),
      p_kind: kind,
      p_limit: limit,
    })
    if (error) {
      console.error("TTS BUDGET BUMP FAILED:", error.message)
      // 失敗時は保守的に通す (正常運用で DB 落ちているなら TTS 側も失敗する)。
      return { ok: true }
    }
    const newCount = typeof data === "number" ? data : -1
    if (newCount < 0) {
      console.warn("TTS BUDGET EXCEEDED:", kind, "limit=", limit)
      return { ok: false, reason: "DAILY_BUDGET_EXCEEDED" }
    }
    return { ok: true }
  } catch (error) {
    console.error("TTS BUDGET BUMP THREW:", error)
    return { ok: true }
  }
}

/**
 * Google へのリクエスト 1 回ごとに必ず通す。月の上限に達しているか、数えられなければ throw して止める。
 * 日次カウンタの表を、月初日の行として使い回す。
 */
export async function reserveMonthlySpeechRequest(): Promise<void> {
  const { data, error } = await getSupabase().rpc("bump_tts_counter", {
    p_date: `${currentPeriodDateJst().slice(0, 7)}-01`,
    p_kind: "google_speech_month",
    p_limit: MONTHLY_SPEECH_REQUEST_LIMIT,
  })
  if (error) throw new Error(`speech counter failed: ${error.message}`)
  if (typeof data !== "number" || data < 0) throw new Error("monthly speech request limit reached")
}

/** 失敗を記録して 6 時間 cooldown にする。 */
export async function recordTtsFailure(
  textHash: string,
  reason: string,
): Promise<void> {
  try {
    const supabase = getSupabase()
    const retryAfter = new Date(Date.now() + FAILURE_COOLDOWN_HOURS * 60 * 60 * 1000).toISOString()
    const { error } = await supabase
      .from("tts_failures")
      .upsert(
        {
          text_hash: textHash,
          reason: reason.slice(0, 200),
          failed_at: new Date().toISOString(),
          retry_after: retryAfter,
        },
        { onConflict: "text_hash" },
      )
    if (error) {
      console.error("TTS FAILURE RECORD FAILED:", error.message)
    }
  } catch (error) {
    console.error("TTS FAILURE RECORD THREW:", error)
  }
}

async function isInFailureCooldown(textHash: string): Promise<boolean> {
  try {
    const supabase = getSupabase()
    const { data, error } = await supabase
      .from("tts_failures")
      .select("retry_after")
      .eq("text_hash", textHash)
      .maybeSingle()
    if (error) {
      console.warn("TTS FAILURE READ failed, treating as not-cooldown:", error.message)
      return false
    }
    const row = data as { retry_after?: string } | null
    if (!row?.retry_after) return false
    return new Date(row.retry_after) > new Date()
  } catch (error) {
    console.warn("TTS FAILURE READ threw, treating as not-cooldown:", error)
    return false
  }
}
