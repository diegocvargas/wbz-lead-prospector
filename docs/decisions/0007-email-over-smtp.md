# ADR-0007: Outreach email over plain SMTP, provider chosen by config

**Status:** Proposed (needs Diego's choice of mailbox)
**Date:** 2026-12-25
**Deciders:** Diego

## Context
M3 sends approved first-contact emails: plain text, at most 20 a day, each one read and approved by a person. These are still unsolicited commercial emails, and most providers have a rule about them. Read on 2026-12-25:

| Provider | Rule | Fit |
| --- | --- | --- |
| Resend | [Acceptable use](https://resend.com/legal/acceptable-use) forbids cold outreach | No |
| Hostinger mailbox | [Terms](https://hostinger.com/tos), section 12, forbid unsolicited commercial email without opt-in, and a breach can suspend the account | No. The CRM's VPS is on the same account |
| Google Workspace | [Use policy](https://workspace.google.com/terms/use_policy/) forbids unsolicited **bulk** email | Possible: individually reviewed, low volume. A grey area, not a guarantee |

Policies change, so check the current text before choosing.

## Options considered

### A: A transactional email API (Resend, Postmark, SES)
**Pros:** delivery webhooks, simple HTTP. **Cons:** they are built for opted-in mail; cold outreach risks the account.

### B: SMTP through a normal business mailbox
**Pros:** works with any provider, replies land in a mailbox the operator already reads, no lock-in. **Cons:** no delivery webhooks, so bounces and replies are marked by hand in the Outbox for now.

## Decision
Option B. `SMTP_URL` selects the mailbox, `brand.senderEmail` the address. Sending is **off by default** (`OUTBOUND_ENABLED=false`) and stays off until every setting is present.

Dependencies added:
- `nodemailer`: SMTP with TLS, auth and correct MIME headers. It has no dependencies of its own and runs on Node and on Workers (`nodejs_compat`).
- `@anthropic-ai/sdk`: the official Claude client (typed errors, timeouts).

## Consequences
- The sender must be on its own subdomain with SPF, DKIM and DMARC, so a reputation problem never reaches the main domain.
- Every email has `List-Unsubscribe` and `List-Unsubscribe-Post` ([RFC 8058](https://www.rfc-editor.org/rfc/rfc8058)). The provider's DKIM signature must cover both headers for mail clients to show the button.
- An SMTP failure after the message body was handed over is ambiguous. The app marks it `failed` and asks the operator to look in the mailbox; it never resends on its own.
- Reading replies and bounces from the mailbox automatically is a later step (M5, with follow-ups that must stop on reply).
