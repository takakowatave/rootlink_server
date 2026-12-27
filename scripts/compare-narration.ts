/**
 * 管理画面のナレーション用。日本語とイギリス英語とアメリカ英語を同じ声で続けて読み、雰囲気がそろうかを聴く。
 *   npx tsx scripts/compare-narration.ts <出力フォルダ>
 * gcloud にログイン済みで Text-to-Speech API が有効なこと、ffmpeg があることが前提。DB は書き換えない。
 */
import { execFileSync } from "node:child_process"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { findUnnaturalPauses, runFfmpeg } from "../src/lib/speechPauses.js"

const outDir = process.argv[2]
if (!outDir) throw new Error("出力フォルダが必要")

const LINES = [
  { lang: "ja-JP", text: "こんにちは、Cuppa Englishです。今日の表現はこちら。" },
  { lang: "en-GB", text: "Sorry for being slow to get back to you." },
  { lang: "ja-JP", text: "返信が遅くなってごめんなさい、という意味です。" },
  { lang: "en-US", text: "Sorry it took me so long to get back to you." },
] as const

/** Chirp は同じ名前の声が各言語にある。Neural2 は言語ごとに別の声なので、女声どうしを組み合わせる。 */
const VOICES: Record<string, (lang: string) => string> = {
  "chirp3-aoede": (lang) => `${lang}-Chirp3-HD-Aoede`,
  "chirp3-kore": (lang) => `${lang}-Chirp3-HD-Kore`,
  "chirp3-leda": (lang) => `${lang}-Chirp3-HD-Leda`,
  neural2: (lang) => (lang === "ja-JP" ? "ja-JP-Neural2-B" : lang === "en-GB" ? "en-GB-Neural2-A" : "en-US-Neural2-F"),
}

const gcloud = (...args: string[]) =>
  execFileSync("gcloud", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
const headers = {
  Authorization: `Bearer ${gcloud("auth", "print-access-token")}`,
  "x-goog-user-project": gcloud("config", "get-value", "project"),
  "Content-Type": "application/json",
}

await mkdir(outDir, { recursive: true })
for (const [name, voiceFor] of Object.entries(VOICES)) {
  try {
    const parts: Buffer[] = []
    const notes: string[] = []
    for (const { lang, text } of LINES) {
      const res = await fetch("https://texttospeech.googleapis.com/v1/text:synthesize", {
        method: "POST",
        headers,
        body: JSON.stringify({
          input: { text },
          voice: { languageCode: lang, name: voiceFor(lang) },
          audioConfig: { audioEncoding: "MP3", sampleRateHertz: 24000 },
        }),
      })
      if (!res.ok) throw new Error(`${voiceFor(lang)} ${res.status} ${(await res.text()).slice(0, 200)}`)
      const { audioContent } = (await res.json()) as { audioContent: string }
      const mp3 = Buffer.from(audioContent, "base64")
      const pauses = await findUnnaturalPauses(text, mp3)
      if (pauses.length > 0) notes.push(`${lang} ${pauses.map((p) => p.durationSec).join("/")}秒`)
      parts.push(await runFfmpeg(["-i", "pipe:0", "-ac", "1", "-ar", "24000", "-f", "s16le", "pipe:1"], mp3))
      parts.push(Buffer.alloc(24000))
    }
    const mp3 = await runFfmpeg(
      ["-f", "s16le", "-ar", "24000", "-ac", "1", "-i", "pipe:0", "-b:a", "128k", "-f", "mp3", "pipe:1"],
      Buffer.concat(parts),
    )
    await writeFile(join(outDir, `narration-${name}.mp3`), mp3)
    console.log(`${name}: ok 途切れ ${notes.join(", ") || "なし"}`)
  } catch (error) {
    console.log(`${name}: ${error instanceof Error ? error.message : String(error)}`)
  }
}
