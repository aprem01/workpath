/**
 * Outbound transactional email.
 *
 * One seam, two providers behind it, whichever is credentialed.
 *
 * Resend -> SendGrid -> Postmark, all in one day, then back to Resend as
 * a second option on 2026-11-22. The history is worth keeping because it
 * explains the shape:
 *
 *   SendGrid  no longer has a free tier at all — the 60 day trial ends
 *             and the account drops to 0 emails/month.
 *   Postmark  Developer plan is 100 emails/month with no expiry and
 *             needs only a DKIM TXT plus a Return-Path CNAME, no MX, so
 *             Namecheap Email Forwarding for hello@payranker.io keeps
 *             working. It is the better fit — but it needs an account
 *             nobody has created yet.
 *   Resend    needs an MX and a TXT on a `send.` subdomain (which does
 *             NOT disturb forwarding on the root) and there is already a
 *             live account. Its free plan caps the number of DOMAINS,
 *             which is the actual constraint here, not the send volume.
 *
 * Resend is tried first purely because a working key exists for it. If
 * POSTMARK_SERVER_TOKEN is ever set, drop RESEND_API_KEY and this file
 * switches back with no other change anywhere.
 *
 * Three provider swaps have now touched only this file and none of the
 * three call sites. That is the whole point of it.
 *
 * Env (set EMAIL_FROM plus exactly one of the two keys):
 *   RESEND_API_KEY        — "re_…", from resend.com/api-keys.
 *   POSTMARK_SERVER_TOKEN — Server API token, from the Server's API
 *                           Tokens tab. NOT the Account API token.
 *   EMAIL_FROM            — "PayRanker <hello@payranker.io>", or a bare
 *                           address. The domain must be verified with
 *                           whichever provider is active, or the send is
 *                           rejected — Postmark with ErrorCode 400/401,
 *                           Resend with a 403.
 */

export interface SendResult {
  sent: boolean;
  /** Set when the send failed, for logs. Never shown to a user verbatim. */
  error?: string;
  /** false when no provider is configured — a setup gap, not a failure. */
  configured: boolean;
}

/**
 * Is outbound email switched on at all?
 *
 * Callers use this to tell "we emailed you" apart from "we cannot email
 * yet". Depends only on server config, never on the recipient, so it is
 * safe to report to a client without leaking whether an account exists.
 */
export function isEmailConfigured(): boolean {
  return Boolean(activeProvider() && fromAddress());
}

/**
 * Which provider has credentials, or null if none does.
 *
 * Resend first only because a working key exists for that account.
 * There is no fallback chain on purpose: trying the second provider
 * after the first returns an error would turn a misconfigured sender
 * into duplicate deliveries, and a reset email sent twice means two
 * live tokens for one request.
 */
function activeProvider(): "resend" | "postmark" | null {
  if (resendKey()) return "resend";
  if (serverToken()) return "postmark";
  return null;
}

// Same trimming rationale as the Postmark token below: a trailing
// newline from `vercel env add` becomes a bare 401 that reads exactly
// like a wrong key.
function resendKey(): string {
  return (process.env.RESEND_API_KEY || "").trim();
}

// Trimmed because the token goes into a header verbatim. A trailing
// newline picked up from `vercel env add` would otherwise produce a bare
// 401 that reads exactly like a wrong token.
function serverToken(): string {
  return (process.env.POSTMARK_SERVER_TOKEN || "").trim();
}

function fromAddress(): string {
  // SENDGRID_FROM / RESEND_FROM are read as fallbacks so a half-migrated
  // environment still sends rather than silently going quiet.
  return (
    process.env.EMAIL_FROM ||
    process.env.SENDGRID_FROM ||
    process.env.RESEND_FROM ||
    ""
  ).trim();
}

/**
 * Postmark ErrorCodes, narrowed to the ones that actually occur here.
 *
 * These strings are for logs only. 406 in particular must never reach a
 * caller: it would reveal that a given address has bounced before, which
 * turns any "we sent you a link" endpoint back into an enumeration oracle.
 */
function describeFailure(code: number | undefined, status: number): string {
  if (status === 401) return "bad server token (http 401)";
  switch (code) {
    case 10:
      return "bad server token";
    case 300:
      return "invalid request — check EMAIL_FROM and the recipient address";
    case 400:
      return "sender signature not confirmed — the Postmark link is unclicked";
    case 401:
      return "sender signature not found — EMAIL_FROM must match it exactly";
    case 405:
    case 412:
      return "account pending Postmark approval — off-domain sends are blocked";
    case 406:
      return "recipient suppressed by Postmark (earlier bounce or complaint)";
    case 429:
      return "rate limited by Postmark";
    default:
      return code ? `postmark error ${code}` : `http ${status}`;
  }
}

export interface SendOptions {
  to: string;
  subject: string;
  html: string;
  text?: string;
}

export async function sendEmail(opts: SendOptions): Promise<SendResult> {
  const from = fromAddress();
  const which = activeProvider();
  if (!which || !from) {
    return { sent: false, configured: false, error: "email not configured" };
  }
  return which === "resend"
    ? sendViaResend(opts, resendKey(), from)
    : sendViaPostmark(opts, serverToken(), from);
}

/**
 * Resend's errors are a `name` plus a human message. The ones that bite
 * are `validation_error` for an unverified sending domain and a 403 for
 * the free plan's "you may only send to your own address" rule, both of
 * which look like success-shaped 200s to nobody — they are real HTTP
 * failures, so status alone is enough to branch on.
 */
async function sendViaResend(
  opts: SendOptions,
  key: string,
  from: string
): Promise<SendResult> {
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from,
        to: [opts.to],
        subject: opts.subject,
        html: opts.html,
        ...(opts.text ? { text: opts.text } : {}),
      }),
    });
    const body = (await res.json().catch(() => null)) as
      | { id?: string; name?: string; message?: string }
      | null;

    if (res.ok && body?.id) return { sent: true, configured: true };

    console.error(
      "resend error:",
      res.status,
      body?.name,
      (body?.message || "").slice(0, 300)
    );
    return {
      sent: false,
      configured: true,
      // The message is Resend's own and can name the recipient, so it is
      // logged above but never returned to a caller that might surface
      // it — same reasoning as the Postmark 406 case.
      error:
        res.status === 403
          ? "sending domain not verified for this Resend account"
          : `resend ${body?.name || res.status}`,
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error("resend send failed:", msg);
    return { sent: false, configured: true, error: msg };
  }
}

async function sendViaPostmark(
  opts: SendOptions,
  token: string,
  from: string
): Promise<SendResult> {
  try {
    const res = await fetch("https://api.postmarkapp.com/email", {
      method: "POST",
      headers: {
        "X-Postmark-Server-Token": token,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        // Postmark takes the whole "Name <addr>" string, so unlike
        // SendGrid there is nothing to parse apart here.
        From: from,
        To: opts.to,
        Subject: opts.subject,
        HtmlBody: opts.html,
        ...(opts.text ? { TextBody: opts.text } : {}),
        // Transactional stream. Sending these on a broadcast stream
        // would get password resets batched and delayed.
        MessageStream: "outbound",
      }),
    });

    // Postmark answers 200 with ErrorCode 0 on success. On failure the
    // numeric ErrorCode in the body says far more than the HTTP status
    // does — a 422 alone cannot tell an unconfirmed signature apart from
    // a suppressed recipient — so read the body before deciding.
    const body = (await res.json().catch(() => null)) as
      | { ErrorCode?: number; Message?: string; MessageID?: string }
      | null;

    if (res.ok && body?.ErrorCode === 0) {
      return { sent: true, configured: true };
    }

    console.error(
      "postmark error:",
      res.status,
      body?.ErrorCode,
      (body?.Message || "").slice(0, 300)
    );
    return {
      sent: false,
      configured: true,
      error: describeFailure(body?.ErrorCode, res.status),
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error("postmark send failed:", msg);
    return { sent: false, configured: true, error: msg };
  }
}
