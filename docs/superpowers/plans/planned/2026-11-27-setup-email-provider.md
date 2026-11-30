# Plan (rev 2) — Transactional email provider (magic links + later verification)

> **Status (2026-11-30): Planned — deferred provider research.**
> **Evidence:** Personal invitations ship without an email service; no transactional-mailer integration is present.
> **Current scope:** Recheck provider capabilities, pricing, and sender requirements when automated delivery or account email verification resumes.
> [Plan index](../README.md). The dated status note takes precedence over the original task list.

**Date:** 2026-11-27 (revised after critique + provider research)
**Original planning status:** DEFERRED on 2026-11-30. The initial release uses
[personal reviewer invitations shared manually](../implemented/2026-11-30-personal-reviewer-invitations.md),
so an email provider and sending domain are not prerequisites. This document
supersedes the Resend-only guide as historical provider research for later
automated delivery and org-user verification. Recheck provider capabilities,
pricing, and delivery assumptions when that work resumes.

## The R1 problem, restated
Magic links must reach EXTERNAL reviewers (sap.com / emarsys.com). Resend's free
shared sender `onboarding@resend.dev` delivers ONLY to the Resend account
owner's own address; sending to anyone else requires a DNS-verified domain you
own. So on Resend, a domain is a hard prerequisite for real reviewer delivery.

## Provider research outcome (verified against official docs this round)
Two providers REMOVE the domain prerequisite by letting you verify a SINGLE
sender email address (confirm by clicking a link in an inbox you own), then send
to arbitrary recipients on the free tier:

| Provider | Free tier | Arbitrary recipients? | Sender verify | Node SDK | Notable gotcha |
|---|---|---|---|---|---|
| **SMTP2GO** | 1,000/mo, 200/day (25/hr while domain unverified) | Yes | single address OR domain | `smtp2go-nodejs` | new-account review period; 25/hr throttle on single-address |
| **Mailjet** | 6,000/mo, 200/day | Yes | single address OR domain | `node-mailjet` | **free-tier emails carry Mailjet branding/logo** |
| **Resend** | 3,000/mo | **No (owner-only on shared sender)** | **domain required** | `resend` | cleanest API; needs a domain for reviewers |

### The deliverability caveat (carry into the decision — not a free lunch)
BOTH SMTP2GO and Mailjet DOCS warn that single-address sending WITHOUT domain
SPF/DKIM alignment has weaker deliverability; NEITHER guarantees inbox placement
at strict corporate filters (SAP/Emarsys). So:
- "No domain needed to SEND" = true.
- "Reliably lands in a SAP inbox" = still favors a DNS-verified domain on any
  provider. A ~$10/yr domain + DKIM/SPF is the real fix for corporate
  deliverability, independent of which provider.
Treat single-address sending as fine for YOUR-OWN-inbox testing and best-effort
beta delivery; expect spam-folder risk at corporate recipients until a domain is
verified.

### Could-not-verify flags (from research, surface to user)
- SMTP2GO's exact single-email verification UI steps (support KB bot-blocked).
- Whether Mailjet injects an unsubscribe link on transactional mail / has a new-
  account approval delay.
- Actual sap.com/emarsys.com inbox placement for any provider.

## Recommendation (for your decision — a product call, not confirmed)
1. **Fastest path to real reviewers, $0, no domain:** SMTP2GO (no vendor branding
   on the email; accept 25/hr throttle + spam-risk at corporate inboxes) or
   Mailjet (higher volume, but a Mailjet logo on your login email — poor look for
   an auth email). Between these, SMTP2GO is the better fit for a clean login
   email.
2. **Best deliverability, ~$10/yr:** ANY provider + a domain you own (DKIM/SPF).
   This is what actually gets magic links reliably into SAP inboxes. A domain
   also doubles as a nicer app URL (custom domain on Railway).
3. Keep the decision reversible: the code targets a thin email interface
   (below), so switching provider or adding a domain later is an env change, not
   a rewrite.

## What I build (provider-agnostic)
- `src/services/email.js` with a small interface, e.g.
  `sendMagicLink({ to, url, prototypeName })` (and later
  `sendVerification({to,url})`). ONE adapter behind it for the chosen provider
  (HTTP API via `fetch`, or the official SDK). Provider + sender read from env.
- **Explicit prod configuration (R1):** when magic links are enabled, missing/
  invalid email config MUST fail loudly. A missing API key or rejected sender
  must NOT (a) report a successful send, nor (b) silently fall back to the dev
  console-logging path. Dev/test (no key) logs the link to console so flows are
  testable offline; prod requires real config.
- **Never log** recipient addresses or the raw magic-link token in production.

## Delivery semantics (R6 half)
- Email send happens OUTSIDE any DB transaction (no open txn across network I/O).
- A send failure/timeout is surfaced as a FAILURE to the admin (never "sent"),
  with idempotent retry. Define admin-visible states: queued / sent / failed.
- Provider 4xx (bad sender, quota) vs 5xx/timeout (retryable) handled distinctly.
- Rate-limit interplay with resend/request-link lives in the reviewer-magic-link
  plan's R6 section; this plan owns only the provider-error surface.

## Env vars (set once you pick a provider + give me the key)
- `EMAIL_PROVIDER` = `smtp2go` | `mailjet` | `resend` (explicit; no default in prod)
- `EMAIL_API_KEY` (secret)  — provider API key
- `EMAIL_FROM` — the VERIFIED sender address (single-address or domain-based)
- (Mailjet uses an API key + secret pair → `EMAIL_API_KEY` + `EMAIL_API_SECRET`.)

## Open decisions (need your confirmation)
1. **Provider:** SMTP2GO (clean, no branding, 1k/mo) vs Mailjet (6k/mo, has logo)
   vs Resend (needs domain). Recommend SMTP2GO to start.
2. **Domain now or later?** Start single-address ($0) accepting corporate spam
   risk, OR register a ~$10/yr domain now for reliable SAP deliverability.
   Reversible either way.
