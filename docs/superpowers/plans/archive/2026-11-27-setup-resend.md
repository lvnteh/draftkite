# Setup guide — Resend (transactional email)

> **Status (2026-11-30): Archived — superseded setup guide.**
> **Evidence:** The provider-neutral email research supersedes this Resend-only guide; email is deferred.
> **Current scope:** Provider setup is not a prerequisite for current reviewer invitations. Historical prices and shared-sender claims require rechecking before use.
> [Plan index](../README.md). The dated status note takes precedence over the original task list.

> **SUPERSEDED (2026-11-27)** by
> [`../planned/2026-11-27-setup-email-provider.md`](../planned/2026-11-27-setup-email-provider.md),
> which is provider-neutral (SMTP2GO / Mailjet / Resend) and addresses critique
> finding R1: Resend's free shared sender delivers only to the account owner, so
> real reviewers need either a verified domain (Resend) or a provider that allows
> single-address sender verification (SMTP2GO / Mailjet). Kept for history.

**Date:** 2026-11-27
**Original planning status:** SUPERSEDED — see the provider-neutral email plan.
**Why:** We need to send email for (a) reviewer magic links and (b) later
org-user signup verification. Resend is the delivery pipe; it is NOT auth or a
database. Free tier: 3,000 emails/month, 100/day — far above our beta needs.

## What YOU register (in parallel; no code needed from you)
1. **Create a Resend account** at resend.com (free).
2. **Create an API key** (Dashboard → API Keys → Create). Copy it once —
   it is shown only at creation. Starts with `re_...`.
3. **Sending identity — pick one:**
   - **Shared sender (no domain):** send from `onboarding@resend.dev`. Zero
     setup, works instantly. Fine for the beta; looks less official. **Start
     here** unless you already have a domain.
   - **Your own domain (later/optional):** Dashboard → Domains → Add domain →
     Resend shows ~3 DNS records (DKIM/SPF, sometimes a return-path CNAME). Add
     them at your DNS provider; wait for "Verified." Then send from
     `noreply@yourdomain`. NOTE: you cannot use `*.up.railway.app` — that domain
     is Railway's, you can't edit its DNS, so it can't be verified.
4. **Hand me the API key** — I'll store it as a Railway env var
   `RESEND_API_KEY` (production). Never commit it; it's a secret.

## What I do (code)
- Add the `resend` npm package (official SDK) — or call the REST API directly
  with `fetch` to avoid a dependency; decide at implementation.
- A small `src/services/email.js` with one verb, e.g.
  `sendMagicLink({ to, url, prototypeName })` and later
  `sendVerification({ to, url })`. It reads `RESEND_API_KEY` and a
  `EMAIL_FROM` env (default `onboarding@resend.dev`).
- Local/dev fallback: when `RESEND_API_KEY` is absent (dev/test), DON'T send —
  log the link to the console (and/or write it to a dev inbox file) so flows are
  testable offline without a live Resend account. Mirrors the storage/db
  local-fallback pattern already used in this codebase.
- Never put user email addresses or the magic-link token into logs in
  production; treat the address as private.

## Env vars (I set these in Railway once you give me the key)
- `RESEND_API_KEY` = `re_...` (secret)
- `EMAIL_FROM` = `onboarding@resend.dev` (or `noreply@yourdomain` once verified)

## Deliverability notes
- The shared `resend.dev` sender has Resend's reputation; fine for low volume to
  known corporate inboxes (sap.com/emarsys.com). If links land in spam, that's
  the signal to move to a verified own-domain sender.
- Magic-link emails should be plain and short (one sentence + the button/URL +
  an expiry note) to avoid spam heuristics.
