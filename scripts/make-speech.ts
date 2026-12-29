/**
 * 一覧の文をまとめて本番と同じ声で読み上げ、途切れと語尾の切れを検査して mp3 に保存する。DB と Storage には触らない。
 *   npx tsx scripts/make-speech.ts <一覧.tsv> <出力フォルダ> [上限の文字数 (既定 100000)]
 * 一覧は 1 行に「ファイル名<タブ>文」。gcloud にログイン済みで、ffmpeg があること。
 * 保存済みのファイルは飛ばすので、途中で止まっても同じコマンドで続きから作れる。
 * どちらかが直らなかった文は rejected/ に分けて保存し、rejected.tsv に書き出す。
 */
import { existsSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { synthesizeSpeech } from "../src/lib/googleSpeech.js"

const [listPath, outDir, limitArg] = process.argv.slice(2)
if (!listPath || !outDir) throw new Error("一覧の TSV と出力フォルダが必要")
const charLimit = Number(limitArg ?? 100_000)
if (!Number.isInteger(charLimit) || charLimit <= 0) throw new Error("上限の文字数は正の整数")

const rows = (await readFile(listPath, "utf8")).split(/\r?\n/).filter(Boolean).map((line, i) => {
  const [file, text, ...rest] = line.split("\t")
  if (!file || !/^[\w.-]+\.mp3$/.test(file) || !text?.trim() || rest.length) throw new Error(`${i + 1} 行目の形がおかしい`)
  return { file, text: text.trim() }
})
if (new Set(rows.map((row) => row.file)).size !== rows.length) throw new Error("ファイル名が重なっている")

const rejectedDir = join(outDir, "rejected")
await mkdir(rejectedDir, { recursive: true })
const queue = rows.filter(({ file }) => !existsSync(join(outDir, file)))
const skipped = rows.length - queue.length
let chars = 0
let saved = 0
const rejected: string[] = []

async function worker() {
  for (let row = queue.shift(); row; row = queue.shift()) {
    const { file, text } = row
    const { mp3, pauses, cutEnd } = await synthesizeSpeech({
      text,
      beforeRequest: async () => {
        if (chars + text.length > charLimit) throw new Error(`上限の ${charLimit} 字に達したので止めた`)
        chars += text.length
      },
    })
    if (pauses.length > 0 || cutEnd) {
      await writeFile(join(rejectedDir, file), mp3)
      rejected.push(`${file}\t${text}\t${[...pauses.map((p) => `${p.startSec}+${p.durationSec}`), ...(cutEnd ? ["語尾"] : [])].join(",")}`)
    } else {
      await writeFile(join(outDir, file), mp3)
      saved++
    }
  }
}

const results = await Promise.allSettled(Array.from({ length: 6 }, worker))
await writeFile(join(outDir, "rejected.tsv"), rejected.map((line) => `${line}\n`).join(""))
console.log(`保存 ${saved} / 作成済み ${skipped} / 検査で不合格 ${rejected.length} / 使った文字 ${chars}`)
const failure = results.find((result) => result.status === "rejected")
if (failure) throw failure.reason
