const RESEND_ENDPOINT = "https://api.resend.com/emails";
const DEFAULT_FROM = "RootLink <noreply@rootlink.app>";

type SendEmailArgs = {
  to: string;
  subject: string;
  html: string;
  from?: string;
  replyTo?: string;
};

export async function sendEmail({ to, subject, html, from, replyTo }: SendEmailArgs) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.warn("[sendEmail] RESEND_API_KEY missing, skipping send");
    return { ok: false as const, reason: "MISSING_API_KEY" };
  }

  const res = await fetch(RESEND_ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      from: from ?? DEFAULT_FROM,
      to,
      subject,
      html,
      ...(replyTo ? { reply_to: replyTo } : {}),
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    console.error("[sendEmail] Resend API error:", res.status, text);
    return { ok: false as const, reason: "SEND_FAILED" };
  }

  return { ok: true as const };
}

type ReportEmailArgs = {
  kind: "word" | "phrase" | "deck_request"
  content: string
  reason: string
  message?: string
  pageUrl?: string
  reporterEmail?: string | null
  userId?: string | null
}

const KIND_LABEL: Record<ReportEmailArgs["kind"], string> = {
  word: "単語",
  phrase: "フレーズ",
  deck_request: "教材リクエスト",
}

const SUBJECT_PREFIX: Record<ReportEmailArgs["kind"], string> = {
  word: "[RootLink 報告]",
  phrase: "[RootLink 報告]",
  deck_request: "[RootLink リクエスト]",
}

const HEADER_TITLE: Record<ReportEmailArgs["kind"], string> = {
  word: "単語報告が届きました",
  phrase: "フレーズ報告が届きました",
  deck_request: "教材リクエストが届きました",
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

export function renderReportEmail(args: ReportEmailArgs) {
  const kindLabel = KIND_LABEL[args.kind]
  const subject = `${SUBJECT_PREFIX[args.kind]} ${kindLabel}: ${args.content} (${args.reason})`
  const reporter = args.reporterEmail
    ? `${escapeHtml(args.reporterEmail)}${args.userId ? ` (user_id: ${escapeHtml(args.userId)})` : ""}`
    : "未ログイン (匿名)"
  const messageHtml = args.message
    ? `<p style="font-size: 14px; margin: 16px 0 0; white-space: pre-wrap;">${escapeHtml(args.message)}</p>`
    : `<p style="font-size: 14px; color: #999; margin: 16px 0 0;">(詳細記入なし)</p>`
  const pageLink = args.pageUrl
    ? `<a href="${escapeHtml(args.pageUrl)}" style="color: #00AD82; text-decoration: none;">${escapeHtml(args.pageUrl)}</a>`
    : "(不明)"

  return {
    subject,
    html: `
<!doctype html>
<html>
  <body style="font-family: -apple-system, BlinkMacSystemFont, 'Helvetica Neue', sans-serif; color: #111; line-height: 1.7;">
    <div style="max-width: 560px; margin: 0 auto; padding: 32px 24px;">
      <h2 style="font-size: 18px; margin: 0 0 16px;">${HEADER_TITLE[args.kind]}</h2>
      <table style="font-size: 14px; width: 100%; border-collapse: collapse;">
        <tr><td style="padding: 4px 8px 4px 0; color: #666; width: 96px;">対象</td><td>${escapeHtml(args.content)}</td></tr>
        <tr><td style="padding: 4px 8px 4px 0; color: #666;">種別</td><td>${escapeHtml(args.reason)}</td></tr>
        <tr><td style="padding: 4px 8px 4px 0; color: #666;">ページ</td><td>${pageLink}</td></tr>
        <tr><td style="padding: 4px 8px 4px 0; color: #666;">報告者</td><td>${reporter}</td></tr>
      </table>
      ${messageHtml}
      <hr style="border: none; border-top: 1px solid #eee; margin: 32px 0 16px;">
      <p style="font-size: 12px; color: #999; margin: 0;">
        RootLink report — <a href="https://www.rootlink.app" style="color: #00AD82; text-decoration: none;">https://www.rootlink.app</a>
      </p>
    </div>
  </body>
</html>
    `.trim(),
  }
}

export function renderAccountDeletedEmail(email: string) {
  return {
    subject: "RootLink 退会手続きが完了しました",
    html: `
<!doctype html>
<html>
  <body style="font-family: -apple-system, BlinkMacSystemFont, 'Helvetica Neue', sans-serif; color: #111; line-height: 1.7;">
    <div style="max-width: 480px; margin: 0 auto; padding: 32px 24px;">
      <h2 style="font-size: 18px; margin: 0 0 16px;">退会手続きが完了しました</h2>
      <p style="font-size: 14px; margin: 0 0 12px;">
        RootLink をご利用いただきありがとうございました。<br>
        <strong>${email}</strong> のアカウントに紐づく個人データは削除されました。
      </p>
      <p style="font-size: 13px; color: #666; margin: 16px 0 0;">
        プライバシーポリシーに基づき、残存する個人データは30日以内に完全に削除されます。<br>
        再度ご利用いただける日を心よりお待ちしております。
      </p>
      <hr style="border: none; border-top: 1px solid #eee; margin: 32px 0 16px;">
      <p style="font-size: 12px; color: #999; margin: 0;">
        RootLink — <a href="https://www.rootlink.app" style="color: #00AD82; text-decoration: none;">https://www.rootlink.app</a>
      </p>
    </div>
  </body>
</html>
    `.trim(),
  };
}


/* =========================
 * 報告者向けメール（CSワークフロー）
 * ========================= */
type ReporterEmailBase = {
  kind: "word" | "phrase" | "deck_request"
  content: string
  reason: string
}

function reporterLayout(title: string, bodyHtml: string) {
  return `
<!doctype html>
<html>
  <body style="font-family: -apple-system, BlinkMacSystemFont, 'Helvetica Neue', sans-serif; color: #111; line-height: 1.7;">
    <div style="max-width: 480px; margin: 0 auto; padding: 32px 24px;">
      <h2 style="font-size: 18px; margin: 0 0 16px;">${title}</h2>
      ${bodyHtml}
      <p style="font-size: 13px; color: #666; margin: 24px 0 0;">このメールに返信していただくと運営に届きます。</p>
      <hr style="border: none; border-top: 1px solid #eee; margin: 32px 0 16px;">
      <p style="font-size: 12px; color: #999; margin: 0;">
        RootLink — <a href="https://www.rootlink.app" style="color: #00AD82; text-decoration: none;">https://www.rootlink.app</a>
      </p>
    </div>
  </body>
</html>
  `.trim()
}

function targetLabel(a: ReporterEmailBase) {
  if (a.kind === "deck_request") return `教材リクエスト（${escapeHtml(a.content)}）`
  return `「${escapeHtml(a.content)}」についてのご報告（${escapeHtml(a.reason)}）`
}

/** 受付メール: 報告を受けた直後に送る */
export function renderReportAckEmail(a: ReporterEmailBase) {
  const isRequest = a.kind === "deck_request"
  return {
    subject: isRequest ? "【RootLink】リクエストありがとうございます" : "【RootLink】ご報告ありがとうございます",
    html: reporterLayout(
      isRequest ? "リクエストを受け付けました" : "ご報告を受け付けました",
      `<p style="font-size: 14px; margin: 0;">${targetLabel(a)}を受け付けました。<br>内容を確認して対応します。対応が終わりましたら改めてお知らせします。</p>`,
    ),
  }
}

/** 完了メール: status=resolved */
export function renderReportResolvedEmail(a: ReporterEmailBase & { fixSummary?: string | null }) {
  const isRequest = a.kind === "deck_request"
  const summary = a.fixSummary
    ? `<p style="font-size: 14px; margin: 12px 0 0; padding: 12px; background: #f6f6f6; border-radius: 8px; white-space: pre-wrap;">${escapeHtml(a.fixSummary)}</p>`
    : ""
  return {
    subject: isRequest ? "【RootLink】リクエストいただいた教材について" : "【RootLink】ご報告いただいた内容を修正しました",
    html: reporterLayout(
      isRequest ? "リクエストに対応しました" : "修正しました",
      `<p style="font-size: 14px; margin: 0;">${targetLabel(a)}に対応しました。</p>${summary}<p style="font-size: 14px; margin: 16px 0 0;">ご協力ありがとうございました。</p>`,
    ),
  }
}

/** 見送りメール: status=dismissed */
export function renderReportDismissedEmail(a: ReporterEmailBase & { replyNote?: string | null }) {
  const note = a.replyNote
    ? `<p style="font-size: 14px; margin: 12px 0 0; padding: 12px; background: #f6f6f6; border-radius: 8px; white-space: pre-wrap;">${escapeHtml(a.replyNote)}</p>`
    : ""
  return {
    subject: "【RootLink】ご報告への対応について",
    html: reporterLayout(
      "ご報告を確認しました",
      `<p style="font-size: 14px; margin: 0;">${targetLabel(a)}を確認しましたが、今回は修正を見送りました。</p>${note}<p style="font-size: 14px; margin: 16px 0 0;">ご報告ありがとうございました。</p>`,
    ),
  }
}
