import 'dotenv/config'
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { serve } from "@hono/node-server";
import auth from "./routes/auth.js";
import stripe from "./routes/stripe.js";
import revenuecat from "./routes/revenuecat.js";
import { resolveQuery, ensureHookForCachedWord } from "./lib/resolveQuery.js";
import { getSupabase } from "./lib/supabase.js";
import {
  generateTTS,
  generatePhraseTTS,
  generatePhraseExampleTTSByText,
  generatePhraseHeadwordTTS,
  generateWordExampleTTS,
  generateWordExampleTTSByText,
  generateNarrationTTS,
  storageObjectExists,
} from "./lib/generateTTS.js";
import { SPEECH_VOICES, type SpeechLang } from "./lib/googleSpeech.js";
import {
  hashExampleText,
  reserveTtsCall,
  recordTtsFailure,
} from "./lib/ttsBudget.js";
import { fetchOxfordAudioUrl } from "./lib/fetchOxfordAudio.js";
import { rateLimit } from "./lib/rateLimit.js";
import { OxfordBudgetExceededError, getOxfordUsage } from "./lib/oxfordGuard.js";
import {
  DAILY_FREE_QUOTA,
  bumpDailyNewWordCount,
  getDailyNewWordCount,
  isPremiumUser,
} from "./lib/dailyNewWordQuota.js";
import { updateDictionaryCachePayload } from "./lib/dictionaryCache.js";
import {
  sendEmail,
  renderReportEmail,
  renderReportAckEmail,
  renderReportResolvedEmail,
  renderReportDismissedEmail,
} from "./lib/sendEmail.js";
import { textModelParams } from "./lib/openaiModels.js";

const app = new Hono();

/* =========================
 * 1. CORS
 * ========================= */
app.use(
  "/*",
  cors({
    origin: (origin) => {
      if (!origin) return "*"; // curl / server-to-server 用

      if (origin === "http://localhost:3000") return origin;
      if (origin.endsWith(".vercel.app")) return origin;
      if (origin === "https://rootlink.vercel.app") return origin;
      if (origin === "https://www.rootlink.jp") return origin;
      if (origin === "https://www.rootlink.app") return origin;
      if (origin === "https://rootlink.app") return origin;

      return null; // 明示的に拒否
    },
    allowMethods: ["GET", "POST", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization"],
  })
);

/* =========================
 * 2. Health check
 * ========================= */
app.get("/", (c) => c.text("OK"));

/* =========================
 * 3. Routes
 * ========================= */
app.route("/auth", auth);
app.route("/stripe", stripe);
app.route("/revenuecat", revenuecat);


/* =========================
 * 4. resolveQuery
 * ========================= */
/**
 * GET と POST で同じ処理を共有する。
 * GET を用意しているのは、Next.js の Data Cache が GET しか載せないため。
 * SSR から POST で叩くとページ表示のたびに毎回ここへ来る。
 */
/**
 * words から語を引く。deck 側は "Earth" "DNA" のように大文字始まりで、words は小文字で登録されていることがある
 * (逆に略語は "PhD" のように大文字のまま登録されている)。元の表記と小文字の両方で引き、
 * dictionary_cache がある行を優先する (同点なら元の表記)。Supabase を読むだけで外部 API は呼ばない。
 */
async function findWordRow(
  supabase: ReturnType<typeof getSupabase>,
  word: string,
): Promise<{ id: string } | null> {
  const lower = word.toLowerCase()
  const candidates = lower === word ? [word] : [word, lower]
  const { data, error } = await supabase
    .from("words")
    .select("id, word, dictionary_cache(word_id)")
    .in("word", candidates)
    .limit(candidates.length)
  if (error || !data) return null
  type Row = { id: string; word: string; dictionary_cache: unknown }
  const rows = data as Row[]
  const hasCache = (r: Row) =>
    Array.isArray(r.dictionary_cache) ? r.dictionary_cache.length > 0 : Boolean(r.dictionary_cache)
  const ranked = [...rows].sort((a, b) => {
    const cache = Number(hasCache(b)) - Number(hasCache(a))
    if (cache !== 0) return cache
    return Number(b.word === word) - Number(a.word === word)
  })
  return ranked[0] ? { id: ranked[0].id } : null
}

async function handleResolve(c: Context, query: string) {
  try {
    if (!query || query.length > 100) {
      return c.json({ ok: false, reason: "INVALID_QUERY" }, 400)
    }

    // Authorization: Bearer <access_token> があれば user を解決する。
    // native の anonymous ユーザーもここに来るので「認証あり」として扱う。
    // 未認証のまま叩く経路 (SSR / 旧ブラウザ) は IP rate limit だけで通し、quota は見ない。
    const token = c.req.header("Authorization")?.replace("Bearer ", "")
    let authUserId: string | null = null
    if (token) {
      try {
        const { getSupabase } = await import("./lib/supabase.js")
        const supabase = getSupabase()
        const { data } = await supabase.auth.getUser(token)
        authUserId = data?.user?.id ?? null
      } catch (error) {
        console.error("RESOLVE AUTH FAILED:", error)
      }
    }

    // 無料ユーザーのプリチェック: 既に当日 20 回に達していれば Oxford/OpenAI を叩く前に止める。
    // premium は無制限 (ここで false のときだけチェック)。
    let premium = false
    if (authUserId) {
      premium = await isPremiumUser(authUserId)
      if (!premium) {
        const used = await getDailyNewWordCount(authUserId)
        if (used >= DAILY_FREE_QUOTA) {
          return c.json({ ok: false, reason: "QUOTA_EXCEEDED" }, 429)
        }
      }
    }

    const result = await resolveQuery(query)

    // cache miss (Oxford/OpenAI を実際に叩いた) 分だけを無料ユーザーに加算する。
    // プリチェックですり抜けた並列ケースでは加算後に閾値を超えることがあるが、
    // Oxford コールは既に発生しているので止められない。IP rate limit (30/min) と
    // oxfordGuard の月次 5000 で全体ブレーキを掛けている。
    if (authUserId && !premium && !result.cached) {
      await bumpDailyNewWordCount(authUserId)
    }

    return c.json(result)
  } catch (error) {
    // 月次コール上限に達した。キャッシュ済みの語は通常どおり返るため、
    // ここに来るのはキャッシュに無い語だけ。
    if (error instanceof OxfordBudgetExceededError) {
      console.error(
        "RESOLVE BLOCKED BY BUDGET:",
        error.used,
        "/",
        error.limit
      )
      return c.json({ ok: false, reason: "UNAVAILABLE" }, 503)
    }

    if (
      error instanceof Error &&
      error.name === "OxfordUsageLimitError"
    ) {
      return c.json(
        {
          ok: false,
          reason: "UNAVAILABLE",
        },
        503
      )
    }

    console.error("RESOLVE HANDLER FAILED:", error)

    return c.json(
      {
        ok: false,
        reason: "INTERNAL_ERROR",
      },
      500
    )
  }
}

app.post("/resolve", rateLimit, async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const query = typeof body?.query === "string" ? body.query.trim() : ""
  return handleResolve(c, query)
})

app.get("/resolve", rateLimit, async (c) => {
  const raw = c.req.query("query")
  const query = typeof raw === "string" ? raw.trim() : ""
  return handleResolve(c, query)
})

// 使用状況の確認用。ダッシュボードを開かずに現在値を取れるようにする。
app.get("/oxford/usage", async (c) => {
  try {
    return c.json({ ok: true, ...(await getOxfordUsage()) })
  } catch (error) {
    console.error("OXFORD USAGE HANDLER FAILED:", error)
    return c.json({ ok: false, reason: "INTERNAL_ERROR" }, 500)
  }
})

/* =========================
 * 4a. Hook lazy generation
 *   OGP・単語詳細から fire-and-forget で叩く。
 *   hook が空なら AI で生成→ dictionary_cache 更新。既存なら noop。
 * ========================= */
app.post("/hook", rateLimit, async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}))
    const word = typeof body?.word === "string" ? body.word.trim() : ""
    if (!word || word.length > 100) {
      return c.json({ ok: false, reason: "INVALID_WORD" }, 400)
    }
    const result = await ensureHookForCachedWord(word)
    const status = result.ok ? 200 : result.reason === "NOT_CACHED" ? 404 : 200
    return c.json(result, status)
  } catch (error) {
    console.error("HOOK HANDLER FAILED:", error)
    return c.json({ ok: false, reason: "INTERNAL_ERROR" }, 500)
  }
})

/* =========================
 * 5. Audio (TTS on demand)
 * ========================= */
app.post("/audio", rateLimit, async (c) => {
  try {
    const body = await c.req.json()
    const word: string = body.word

    if (!word) return c.json({ ok: false, reason: "MISSING_WORD" }, 400)

    const supabase = getSupabase()

    // words + dictionary_cache を同時取得
    const wordRow = await findWordRow(supabase, word)

    type CachePayload = {
      ipa?: string
      audio?: { audioUrl?: string; audioPath?: string }
      ttsInstructions?: string
      [key: string]: unknown
    }

    if (wordRow?.id) {
      const { data: cached } = await supabase
        .from("dictionary_cache")
        .select("payload")
        .eq("word_id", wordRow.id)
        .maybeSingle()

      const cachedPayload = (cached?.payload as CachePayload) ?? null

      // Oxford の公式音声 URL が最優先
      if (cachedPayload?.audio?.audioUrl) {
        return c.json({ ok: true, audioUrl: cachedPayload.audio.audioUrl })
      }

      if (cachedPayload?.audio?.audioPath) {
        const supabaseUrl = process.env.SUPABASE_URL!
        const audioUrl = `${supabaseUrl}/storage/v1/object/public/${cachedPayload.audio.audioPath}`
        return c.json({ ok: true, audioUrl })
      }

      // Lazy backfill: 既存 cache に audio が入っていなくても、Oxford URL を1回取りに行って保存する。
      // 実際に音声が鳴らされる単語だけがコスト対象になる（節約）。
      const oxford = await fetchOxfordAudioUrl(word)
      if (oxford.status === "found") {
        await updateDictionaryCachePayload(wordRow.id, (latest) => ({
          ...(latest ?? {}),
          audio: { audioUrl: oxford.audioUrl },
        }))
        return c.json({ ok: true, audioUrl: oxford.audioUrl })
      }

      // Oxford に音声が確定的に無い語 ("paster" のような派生形など) は
      // TTS でフォールバックする。
      // Oxford が一時的失敗 (transient) の時は絶対にフォールバックしない。
      // Oxford 復活時に本物の音声が取れる可能性を潰さないため。
      if (oxford.status === "no_audio") {
        const audioPath = await generateTTS(word)
        if (!audioPath) return c.json({ ok: false, reason: "TTS_FAILED" }, 500)
        await updateDictionaryCachePayload(wordRow.id, (latest) => ({
          ...(latest ?? {}),
          audio: { audioPath },
        }))
        const supabaseUrl = process.env.SUPABASE_URL!
        const audioUrl = `${supabaseUrl}/storage/v1/object/public/${audioPath}`
        return c.json({ ok: true, audioUrl })
      }

      // transient: Oxford が一時的にコケた / rate limit / budget 超過。
      // 呼び出し側は NO_AUDIO と違って retry-able に扱えるよう別 reason で返す。
      return c.json({ ok: false, reason: "UPSTREAM_FAIL" }, 503)
    }

    // words 表に見出しが無い (dictionary_cache も無い) 状態で /audio を叩かれた
    // ケース。/resolve が先に走っていないと基本ここには来ない。念のため NO_AUDIO で返す。
    return c.json({ ok: false, reason: "NO_AUDIO" }, 404)
  } catch (error) {
    console.error("AUDIO HANDLER FAILED:", error)
    return c.json({ ok: false, reason: "INTERNAL_ERROR" }, 500)
  }
})

/* =========================
 * 5a. Audio for word sense example (TTS on demand)
 * ========================= */
app.post("/audio/word/example", async (c) => {
  try {
    const body = await c.req.json()
    const word: string = body.word
    const senseId: string = body.sense_id
    // optional. deck 画面経由の呼び出しでは deck_words.example 上書きがあるかもしれないので
    // deck_id を渡してもらって解決する。/word 直検索では渡ってこない。
    const deckId: string | undefined =
      typeof body.deck_id === "string" && body.deck_id.length > 0 ? body.deck_id : undefined

    if (!word || !senseId) {
      return c.json({ ok: false, reason: "MISSING_PARAMS" }, 400)
    }

    const supabase = getSupabase()
    const supabaseUrl = process.env.SUPABASE_URL!

    const wordRow = await findWordRow(supabase, word)

    if (!wordRow?.id) {
      return c.json({ ok: false, reason: "WORD_NOT_FOUND" }, 404)
    }

    const { data: cached } = await supabase
      .from("dictionary_cache")
      .select("payload")
      .eq("word_id", wordRow.id)
      .maybeSingle()

    type SenseAudioMap = Record<string, string>
    type Sense = { senseId?: string; example?: string }
    type SenseGroup = { senses?: Sense[] }
    type CachePayload = {
      senseGroups?: SenseGroup[]
      senseAudioPaths?: SenseAudioMap
      [key: string]: unknown
    }

    const payload = (cached?.payload as CachePayload | null) ?? null
    if (!payload) {
      return c.json({ ok: false, reason: "CACHE_NOT_FOUND" }, 404)
    }

    let cacheExample: string | undefined
    for (const group of payload.senseGroups ?? []) {
      for (const sense of group.senses ?? []) {
        if (sense.senseId === senseId && sense.example) {
          cacheExample = sense.example
          break
        }
      }
      if (cacheExample) break
    }

    // deck 画面経由なら deck_words.example の上書きがあるか確認する。
    // クライアントから本文は受け取らず、必ず DB から引く (任意テキスト TTS 経路を作らない)。
    let deckExample: string | undefined
    if (deckId) {
      const { data: deckRows } = await supabase
        .from("deck_words")
        .select("example, pinned_sense_id")
        .eq("deck_id", deckId)
        .eq("word", word)
        .order("position", { ascending: true })
        .limit(1)
      const row = ((deckRows ?? [])[0] ?? null) as { example?: string | null; pinned_sense_id?: string | null } | null
      // 画面側 (applyDeckOverridesToDictionary) と同じ規則で override 対象の sense を決める。
      // pinned_sense_id があればそれ、なければ senseGroups の先頭 sense。それ以外の sense には適用しない。
      let targetSenseId: string | undefined = row?.pinned_sense_id ?? undefined
      if (!targetSenseId) {
        for (const group of payload.senseGroups ?? []) {
          const first = (group.senses ?? [])[0]
          if (first?.senseId) { targetSenseId = String(first.senseId); break }
        }
      }
      const senseMatches = targetSenseId === senseId
      if (row?.example && senseMatches) {
        deckExample = row.example.trim()
      }
    }

    const textToSpeak = (deckExample || cacheExample || "").trim()
    if (!textToSpeak) {
      return c.json({ ok: false, reason: "NO_EXAMPLE" }, 400)
    }

    const usesHashPath = Boolean(deckExample) && deckExample !== (cacheExample ?? "").trim()
    const textHash = hashExampleText(textToSpeak)

    // 既に Storage にあればそれを返す。budget は消費しない (TTS を呼ばないため)。
    if (usesHashPath) {
      const storagePath = `word-audio/example_v2_${textHash}.mp3`
      if (await storageObjectExists("word-audio", `example_v2_${textHash}.mp3`)) {
        const audioUrl = `${supabaseUrl}/storage/v1/object/public/${storagePath}`
        return c.json({ ok: true, audioUrl })
      }
    } else {
      // cache_example を読み上げるケース: legacy パスを使い回す。
      // senseAudioPaths の shortcut が最速。無ければ Storage を直接見る。
      const cachedPath = payload.senseAudioPaths?.[senseId]
      if (cachedPath) {
        const audioUrl = `${supabaseUrl}/storage/v1/object/public/${cachedPath}`
        return c.json({ ok: true, audioUrl })
      }
      if (await storageObjectExists("word-audio", `example_${senseId}.mp3`)) {
        const audioPath = `word-audio/example_${senseId}.mp3`
        await updateDictionaryCachePayload(wordRow.id, (latest) => {
          const latestMap = (latest?.senseAudioPaths as SenseAudioMap | undefined) ?? {}
          const nextMap: SenseAudioMap = { ...latestMap, [senseId]: audioPath }
          return { ...(latest ?? {}), senseAudioPaths: nextMap }
        })
        const audioUrl = `${supabaseUrl}/storage/v1/object/public/${audioPath}`
        return c.json({ ok: true, audioUrl })
      }
    }

    // ここから TTS を叩く経路。日次 budget と失敗 cooldown をゲートで通す。
    const decision = await reserveTtsCall("word_example", textHash)
    if (!decision.ok) {
      // DAILY_BUDGET_EXCEEDED / RECENT_FAILURE。クライアントは NO_AUDIO と同じに扱う。
      return c.json({ ok: false, reason: decision.reason }, 429)
    }

    const audioPath = usesHashPath
      ? await generateWordExampleTTSByText(textHash, textToSpeak)
      : await generateWordExampleTTS(senseId, textToSpeak)

    if (!audioPath) {
      await recordTtsFailure(textHash, "TTS_FAILED")
      return c.json({ ok: false, reason: "TTS_FAILED" }, 500)
    }

    // legacy パス (cache_example 読み上げ) のときだけ、senseAudioPaths shortcut を更新する。
    // v2 パスは filename hash 自体がキーなので payload には書かない (dictionary_cache を触らない方針)。
    if (!usesHashPath) {
      await updateDictionaryCachePayload(wordRow.id, (latest) => {
        const latestMap = (latest?.senseAudioPaths as SenseAudioMap | undefined) ?? {}
        const nextMap: SenseAudioMap = { ...latestMap, [senseId]: audioPath }
        return { ...(latest ?? {}), senseAudioPaths: nextMap }
      })
    }

    const audioUrl = `${supabaseUrl}/storage/v1/object/public/${audioPath}`
    return c.json({ ok: true, audioUrl })
  } catch (error) {
    console.error("AUDIO WORD EXAMPLE HANDLER FAILED:", error)
    return c.json({ ok: false, reason: "INTERNAL_ERROR" }, 500)
  }
})

function isSpeechLang(value: unknown): value is SpeechLang {
  return typeof value === "string" && Object.hasOwn(SPEECH_VOICES, value)
}

/** lang を送らない呼び出し (OpenAI のころの voice / instructions 指定) は、原稿と指示文から言語を決める。 */
function guessNarrationLang(text: string, instructions: unknown): SpeechLang {
  if (/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(text)) return "ja-JP"
  return typeof instructions === "string" && /\bAmerican\b/i.test(instructions) ? "en-US" : "en-GB"
}

/* =========================
 * 5a-2. Audio for admin narration (Cuppa 長尺動画用)
 * =========================
 * - 認証: Supabase Bearer access_token + ADMIN_EMAILS (env, カンマ区切り) に含まれるメールのみ
 * - 予算: tts_daily_counters.kind='narration' (500/day)
 * - 保存: word-audio bucket に narration_<hash>.mp3 (声/速さ/原稿の合成 hash)
 * - 返却: { ok, audioUrl } (既存の /audio/* と同じ形)
 */
app.post("/audio/narration", async (c) => {
  try {
    const supabaseUrl = process.env.SUPABASE_URL!
    const adminEmailsRaw = process.env.ADMIN_EMAILS ?? ""
    const adminEmails = adminEmailsRaw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)
    if (adminEmails.length === 0) {
      return c.json({ ok: false, reason: "ADMIN_EMAILS_NOT_CONFIGURED" }, 500)
    }

    const token = c.req.header("Authorization")?.replace("Bearer ", "")
    if (!token) return c.json({ ok: false, reason: "UNAUTHENTICATED" }, 401)
    const supabase = getSupabase()
    const { data: authData } = await supabase.auth.getUser(token)
    const email = authData?.user?.email?.toLowerCase()
    if (!email || !adminEmails.includes(email)) {
      return c.json({ ok: false, reason: "NOT_ADMIN" }, 403)
    }

    const body = (await c.req.json().catch(() => ({}))) as {
      text?: unknown
      lang?: unknown
      instructions?: unknown
      speed?: unknown
    }
    const text = typeof body.text === "string" ? body.text.trim() : ""
    const lang = isSpeechLang(body.lang) ? body.lang : guessNarrationLang(text, body.instructions)
    const speedRaw = typeof body.speed === "number" ? body.speed : 1.0
    const speed = Math.max(0.5, Math.min(2.0, speedRaw))

    if (!text) return c.json({ ok: false, reason: "EMPTY_TEXT" }, 400)
    if (text.length > 2000) return c.json({ ok: false, reason: "TEXT_TOO_LONG" }, 400)

    // 同じ声 + 速さ + 原稿 は Storage にキャッシュ共有させる。
    const textHash = hashExampleText(`${SPEECH_VOICES[lang]}::${speed}::${text}`)

    // 既にあれば budget を消費せずに URL だけ返す (/audio/word/example と同じ方針)
    const storagePath = `narration_${textHash}.mp3`
    if (await storageObjectExists("word-audio", storagePath)) {
      const audioUrl = `${supabaseUrl}/storage/v1/object/public/word-audio/${storagePath}`
      return c.json({ ok: true, audioUrl, cached: true })
    }

    const decision = await reserveTtsCall("narration", textHash)
    if (!decision.ok) {
      const status = decision.reason === "DAILY_BUDGET_EXCEEDED" ? 429 : 503
      return c.json({ ok: false, reason: decision.reason }, status)
    }

    const audioPath = await generateNarrationTTS(textHash, text, lang, speed)
    if (!audioPath) {
      await recordTtsFailure(textHash, "NARRATION_TTS_FAILED")
      return c.json({ ok: false, reason: "TTS_FAILED" }, 500)
    }

    const audioUrl = `${supabaseUrl}/storage/v1/object/public/${audioPath}`
    return c.json({ ok: true, audioUrl })
  } catch (error) {
    console.error("AUDIO NARRATION HANDLER FAILED:", error)
    return c.json({ ok: false, reason: "INTERNAL_ERROR" }, 500)
  }
})

type PhraseExampleSource = {
  example_en: string | null
  senses: { sense_id?: string; example_en?: string | null }[] | null
  extra_examples: { en?: string | null }[] | null
}

/**
 * 1 つ目以外の例文が指定されていれば、その文を DB の行から取り出す。
 * 1 つ目の例文 (audio_path に音声があるもの) を指しているときは null。
 */
function pickOtherPhraseExample(card: PhraseExampleSource, extraIndex: unknown, senseId: unknown): { text: string } | null {
  if (extraIndex !== undefined) {
    const extra = typeof extraIndex === "number" ? card.extra_examples?.[extraIndex] : undefined
    return { text: extra?.en?.trim() ?? "" }
  }
  if (typeof senseId !== "string") return null
  const text = card.senses?.find((sense) => sense.sense_id === senseId)?.example_en?.trim()
  return text && text !== card.example_en?.trim() ? { text } : null
}

/* =========================
 * 5b. Audio for phrase example (TTS on demand)
 * =========================
 * - phrase_card_id だけなら 1 つ目の例文
 * - sense_id を足すとその意味の例文、extra_index を足すと extra_examples のその番目の例文
 * - 読ませる文は必ず DB から引く (任意テキスト TTS 経路を作らない)
 */
app.post("/audio/phrase", async (c) => {
  try {
    const body = await c.req.json()
    const phraseCardId: string = body.phrase_card_id

    if (!phraseCardId) {
      return c.json({ ok: false, reason: "MISSING_PHRASE_CARD_ID" }, 400)
    }

    const supabase = getSupabase()
    const supabaseUrl = process.env.SUPABASE_URL!

    const { data: card } = await supabase
      .from("phrase_cards")
      .select("id, example_en, audio_path, senses, extra_examples")
      .eq("id", phraseCardId)
      .maybeSingle()

    if (!card) {
      return c.json({ ok: false, reason: "NOT_FOUND" }, 404)
    }

    const other = pickOtherPhraseExample(card as PhraseExampleSource, body.extra_index, body.sense_id)
    if (other) {
      if (!other.text) return c.json({ ok: false, reason: "NO_EXAMPLE" }, 400)
      const textHash = hashExampleText(other.text)
      const storagePath = `example_${textHash}.mp3`
      if (!(await storageObjectExists("phrase-audio", storagePath))) {
        const decision = await reserveTtsCall("word_example", textHash)
        if (!decision.ok) return c.json({ ok: false, reason: decision.reason }, 429)
        if (!(await generatePhraseExampleTTSByText(textHash, other.text))) {
          await recordTtsFailure(textHash, "PHRASE_EXAMPLE_TTS_FAILED")
          return c.json({ ok: false, reason: "TTS_FAILED" }, 500)
        }
      }
      return c.json({ ok: true, audioUrl: `${supabaseUrl}/storage/v1/object/public/phrase-audio/${storagePath}` })
    }

    if (card.audio_path) {
      const audioUrl = `${supabaseUrl}/storage/v1/object/public/${card.audio_path}`
      return c.json({ ok: true, audioUrl })
    }

    if (!card.example_en) {
      return c.json({ ok: false, reason: "NO_EXAMPLE" }, 400)
    }

    const audioPath = await generatePhraseTTS(card.id, card.example_en)
    if (!audioPath) return c.json({ ok: false, reason: "TTS_FAILED" }, 500)

    await supabase
      .from("phrase_cards")
      .update({ audio_path: audioPath })
      .eq("id", card.id)

    const audioUrl = `${supabaseUrl}/storage/v1/object/public/${audioPath}`
    return c.json({ ok: true, audioUrl })
  } catch (error) {
    console.error("AUDIO PHRASE HANDLER FAILED:", error)
    return c.json({ ok: false, reason: "INTERNAL_ERROR" }, 500)
  }
})

/* =========================
 * 5c. Audio for phrase headword (TTS on demand)
 * ========================= */
app.post("/audio/phrase/headword", async (c) => {
  try {
    const body = await c.req.json()
    const phraseCardId: string = body.phrase_card_id

    if (!phraseCardId) {
      return c.json({ ok: false, reason: "MISSING_PHRASE_CARD_ID" }, 400)
    }

    const supabase = getSupabase()
    const supabaseUrl = process.env.SUPABASE_URL!

    const { data: card } = await supabase
      .from("phrase_cards")
      .select("id, phrase, headword_audio_path")
      .eq("id", phraseCardId)
      .maybeSingle()

    if (!card) {
      return c.json({ ok: false, reason: "NOT_FOUND" }, 404)
    }

    if (card.headword_audio_path) {
      const audioUrl = `${supabaseUrl}/storage/v1/object/public/${card.headword_audio_path}`
      return c.json({ ok: true, audioUrl })
    }

    if (!card.phrase) {
      return c.json({ ok: false, reason: "NO_PHRASE" }, 400)
    }

    const audioPath = await generatePhraseHeadwordTTS(card.id, card.phrase)
    if (!audioPath) return c.json({ ok: false, reason: "TTS_FAILED" }, 500)

    await supabase
      .from("phrase_cards")
      .update({ headword_audio_path: audioPath })
      .eq("id", card.id)

    const audioUrl = `${supabaseUrl}/storage/v1/object/public/${audioPath}`
    return c.json({ ok: true, audioUrl })
  } catch (error) {
    console.error("AUDIO PHRASE HEADWORD HANDLER FAILED:", error)
    return c.json({ ok: false, reason: "INTERNAL_ERROR" }, 500)
  }
})

/* =========================
 * 5c. Content report (word / phrase)
 * ========================= */
/**
 * ユーザーからの「この単語/フレーズの内容が変」報告を受けて、Resend 経由で
 * kiko の受信箱にメール転送する。あわせて content_reports に保存し、
 * 報告者に受付メールを送る（CSワークフロー。対応後の完了メールは 5d）。
 *
 * - 認証必須。Bearer token 無し / Supabase user 引けなかった時点で 401。
 *   匿名投稿を認めるとメール爆撃の材料になるため。
 * - 同一 user が 1時間以内に同じ (kind, content, reason) を投げても
 *   silent success (deduped:true) で握り潰す。
 * - rate limit で1IPあたりの連投も追加で抑える。
 * - 宛先は REPORT_EMAIL_TO env で切り替え可能。未設定なら kiko の Gmail 直送。
 */
const REPORT_DEDUPE_MS = 60 * 60 * 1000
const reportDedupe = new Map<string, number>()
setInterval(() => {
  const now = Date.now()
  for (const [k, expiresAt] of reportDedupe) {
    if (now >= expiresAt) reportDedupe.delete(k)
  }
}, 5 * 60_000).unref?.()

app.post("/report", rateLimit, async (c) => {
  try {
    const body = await c.req.json().catch(() => ({} as Record<string, unknown>))
    const kind = body?.kind
    const content = typeof body?.content === "string" ? body.content.trim() : ""
    const reason = typeof body?.reason === "string" ? body.reason.trim() : ""
    const message = typeof body?.message === "string" ? body.message.trim() : ""
    const pageUrl = typeof body?.pageUrl === "string" ? body.pageUrl.trim() : ""

    if (kind !== "word" && kind !== "phrase" && kind !== "deck_request") {
      return c.json({ ok: false, reason: "INVALID_KIND" }, 400)
    }
    if (!content || content.length > 200) {
      return c.json({ ok: false, reason: "INVALID_CONTENT" }, 400)
    }
    if (!reason || reason.length > 100) {
      return c.json({ ok: false, reason: "INVALID_REASON" }, 400)
    }
    if (message.length > 2000) {
      return c.json({ ok: false, reason: "MESSAGE_TOO_LONG" }, 400)
    }

    // 認証必須。ボット + 匿名メール爆撃を避けるため、Bearer が付いていて
    // Supabase の user が引ける場合のみ受け付ける。
    const token = c.req.header("Authorization")?.replace("Bearer ", "")
    if (!token) return c.json({ ok: false, reason: "UNAUTHORIZED" }, 401)

    const supabase = getSupabase()
    const { data: userRes } = await supabase.auth.getUser(token)
    if (!userRes?.user) return c.json({ ok: false, reason: "UNAUTHORIZED" }, 401)
    const reporterEmail = userRes.user.email ?? null
    const userId = userRes.user.id

    // 重複抑止: 同一 user が 1時間以内に同じ組み合わせを投げても再送しない。
    const dedupeKey = `${userId}|${kind}|${content}|${reason}`
    const now = Date.now()
    const expiresAt = reportDedupe.get(dedupeKey)
    if (expiresAt && expiresAt > now) {
      return c.json({ ok: true, deduped: true })
    }
    reportDedupe.set(dedupeKey, now + REPORT_DEDUPE_MS)

    const to = process.env.REPORT_EMAIL_TO ?? "kikotkk@gmail.com"

    // CSワークフロー: 報告を DB に残す（失敗しても転送メールは送る）
    const { data: inserted, error: insertError } = await supabase
      .from("content_reports")
      .insert({
        user_id: userId,
        reporter_email: reporterEmail,
        kind,
        content,
        reason,
        message: message || null,
        page_url: pageUrl || null,
      })
      .select("id")
      .single()
    if (insertError) console.error("[report] insert failed:", insertError)

    // 報告者への受付メール
    if (reporterEmail) {
      const ack = renderReportAckEmail({ kind, content, reason })
      const ackResult = await sendEmail({ to: reporterEmail, subject: ack.subject, html: ack.html, replyTo: to })
      if (ackResult.ok && inserted?.id) {
        await supabase.from("content_reports").update({ ack_sent_at: new Date().toISOString() }).eq("id", inserted.id)
      }
    }

    const email = renderReportEmail({
      kind,
      content,
      reason,
      message: message || undefined,
      pageUrl: pageUrl || undefined,
      reporterEmail,
      userId,
    })
    const result = await sendEmail({ to, subject: email.subject, html: email.html })
    if (!result.ok) {
      return c.json({ ok: false, reason: "SEND_FAILED" }, 500)
    }
    return c.json({ ok: true })
  } catch (error) {
    console.error("REPORT HANDLER FAILED:", error)
    return c.json({ ok: false, reason: "INTERNAL_ERROR" }, 500)
  }
})

/* =========================
 * 5d. Report notifications (CSワークフロー)
 * ========================= */
/**
 * content_reports のうち status が resolved / dismissed で未通知のものに
 * 完了・見送りメールを送る。DB トリガー（pg_net）と起動時に呼ばれる。
 * 認証なし: 送るのは DB 上で送信待ちになっているものだけで、行の状態は
 * service_role しか変えられないため、外から叩かれても余計な送信は起きない。
 */
async function sendPendingReportNotifications() {
  const supabase = getSupabase()
  const replyTo = process.env.REPORT_EMAIL_TO ?? "kikotkk@gmail.com"
  const { data: rows, error } = await supabase.rpc("claim_report_notifications", { max_rows: 20 })
  if (error) {
    console.error("[report-notify] claim failed:", error)
    return { sent: 0, failed: 0 }
  }
  let sent = 0
  let failed = 0
  for (const r of (rows ?? []) as Array<Record<string, any>>) {
    const base = { kind: r.kind, content: r.content, reason: r.reason }
    const email = r.status === "resolved"
      ? renderReportResolvedEmail({ ...base, fixSummary: r.fix_summary })
      : renderReportDismissedEmail({ ...base, replyNote: r.reply_note })
    const result = await sendEmail({ to: r.reporter_email, subject: email.subject, html: email.html, replyTo })
    if (result.ok) {
      sent++
    } else {
      failed++
      // 次回に再送できるよう戻す
      await supabase.from("content_reports").update({ notified_at: null }).eq("id", r.id)
    }
  }
  return { sent, failed }
}

app.post("/reports/notify-pending", rateLimit, async (c) => {
  try {
    const result = await sendPendingReportNotifications()
    return c.json({ ok: true, ...result })
  } catch (error) {
    console.error("REPORT NOTIFY HANDLER FAILED:", error)
    return c.json({ ok: false, reason: "INTERNAL_ERROR" }, 500)
  }
})

/* =========================
 * 6. Chat (AI Executor)
 * =========================
 * - プロンプトはフロントから受け取る
 * - server は OpenAI API を叩くだけ
 * - API Key は server から出ない
 */
app.post("/chat", async (c) => {
  try {
    // ログイン済みユーザーのみ許可
    const token = c.req.header("Authorization")?.replace("Bearer ", "")
    if (!token) return c.json({ error: "Unauthorized" }, 401)

    const supabase = getSupabase()
    const { data: { user } } = await supabase.auth.getUser(token)
    if (!user) return c.json({ error: "Unauthorized" }, 401)

    const body = await c.req.json();

    const prompt = body?.prompt;

    if (!prompt || typeof prompt !== "string") {
      return c.json(
        { error: "Invalid request: prompt is required" },
        400
      );
    }

    const response = await fetch(
      "https://api.openai.com/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
        },
        body: JSON.stringify({
          ...textModelParams(0.7),
          messages: [{ role: "user", content: prompt }],
        }),
      }
    );

    if (!response.ok) {
      const text = await response.text();
      console.error("🔥 OpenAI API error:", text);
      return c.json({ error: "OpenAI API error" }, 500);
    }

    const data = await response.json();

    const cleaned = data?.choices?.[0]?.message?.content
    ?.replace(/```json|```/g, "")
    ?.trim();
  
  console.log("🧠 Prompt snippet:", prompt.slice(0, 120));
  console.log("🧠 AI raw content:", cleaned);
  

    if (!cleaned) {
      return c.json(
        { error: "Empty response from OpenAI" },
        500
      );
    }

    return c.json(JSON.parse(cleaned));
  } catch (err) {
    console.error("🔥 Server error:", err);
    return c.json({ error: "Server error" }, 500);
  }
});

/* =========================
 * 6. Cloud Run
 * ========================= */
const port = Number(process.env.PORT) || 8080;

serve({
  fetch: app.fetch,
  port,
  hostname: "0.0.0.0",
});

console.log(`🚀 RootLink Server running on port ${port}`);

// 起動時に送信待ちの完了・見送りメールを掃き出す（デプロイ前に溜まった分の救済）
sendPendingReportNotifications().catch((e) => console.error("[report-notify] startup sweep failed:", e))


