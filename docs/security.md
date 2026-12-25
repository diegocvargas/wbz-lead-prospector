# Security baseline

The system holds business contact data (LGPD), API keys that cost money, and a WhatsApp number and email domain whose reputation is hard to rebuild. These are the threats that matter here and the control for each, with the milestone that adds it. Everything in this file applies to every milestone.

## What we protect

1. **Lead data**, so it isn't leaked, kept past an opt-out, or shown in demo mode.
2. **Sending reputation**: the email subdomain, the WhatsApp Business number, and the Instagram account.
3. **Money**: Google, Anthropic and Meta keys, plus budget caps.
4. **Integrity of outbound**, so nothing goes out that Diego did not approve.

## Controls

| Area | Control | Status |
| --- | --- | --- |
| **Auth** | Cloudflare Access JWT verified in the app (signature, issuer, audience). Fails closed. Basic auth only for local or staging | M1 ✅ |
| **Public routes** | Only `/healthz`, `/webhooks/*` and `/o/*` (opt-out links) are public. Each one has its own check: webhook signature or signed token. Bypass Access only for those paths, and add a test that every other route returns 401 without auth | `/o/*` M3 ✅, `/webhooks/*` M4 ✅ |
| **Browser** | Strict CSP (no inline script or style), CSRF origin check, `frame-ancestors 'none'`, HSTS, `no-store` | M1 ✅ |
| **Input** | Zod on every form, query, webhook body, env var and LLM output. Body size limits | M1 ✅, continues |
| **Webhooks** | WhatsApp: verify `X-Hub-Signature-256` with a timing-safe compare on the raw body, return 200 fast, dedupe by message id, enqueue. Old deliveries are accepted, because Meta retries for days: the message id makes a replay a no-op, and the bot does not answer an old message (ADR-0010) | M4 ✅ |
| **CRM webhook** | `X-Wbz-Signature`: HMAC over the time and the raw body, compared in constant time, refused when more than 5 minutes off. 16 KB limit. Repeats and late deliveries change nothing. It can move a lead to four stages, opt it out, or erase it ([ADR-0009](decisions/0009-crm-connection.md)) | ✅ |
| **CRM API calls** | Token only in env, redirects never followed, 15 s timeout, answers checked with Zod, errors kept without response text. Opt-outs go out as hashes, removed from the job once sent | ✅ |
| **Opt-out links** | HMAC-signed token (lead id, channel and the hash of the address), no expiry, one click, no login. A GET never opts out, because mail scanners follow links: the page posts by script or button, and mail clients post directly (RFC 8058). Works even if the lead was deleted | M3 ✅ |
| **SSRF (website audit)** | The audit fetches URLs from untrusted sources. Allow only `http(s)` on ports 80 and 443. Resolve DNS and block private, loopback, link-local and metadata ranges (also after each redirect). At most 5 redirects, 10s timeout, 2 MB body cap, no cookies. Fixture tests for each rule. Residual: DNS rebinding between check and connect (see README) | M2 ✅ |
| **Untrusted text into LLMs** | Website HTML, reviews, Instagram bios and WhatsApp messages can carry prompt injection. Wrap them as quoted data in prompts. Agent tools are scoped to the current lead id on the server, not by what the model passes. Tools that change state validate their arguments. The model can't send first-contact outbound (drafts only) or change stage outside the allowed transitions. The WhatsApp agent can only link to known hosts, and its tools take no lead id | M3 ✅ (scoring, drafts, assistant), M4 ✅ |
| **LLM output** | Zod schema, one retry, then manual review. Rendered escaped, never as HTML. Links in drafts are only the expected `wa.me` and opt-out hosts | M3 ✅ |
| **Outbound kill switch** | `OUTBOUND_ENABLED` env flag (default `false` outside production) checked right before every send, plus the daily cap and the suppression check at send time, not only at draft time | M3 ✅ |
| **Secrets** | Only in env and Wrangler secrets. Validated at startup. Never logged. Keys restricted by API and referrer or IP where the provider allows it (Google key: Places and PageSpeed only). One key per environment. Never rotate `SUPPRESSION_SECRET`; rotate the others yearly or on any leak | M1 ✅, per key |
| **Logs** | No bodies at info level. Phones and emails masked, also inside error messages (M5). No query strings. Request id on every line | M1 ✅ |
| **Audit log** | Who did what: approvals, edits, sends, deletes, exports, opt-outs, config changes. Append-only table. `stage_events` already covers stages | M3 ✅ |
| **Rate limits** | Per-IP limit on public routes. Per-provider token bucket on outgoing API calls, with response caching | Places/PageSpeed M2 ✅, `/o/*` M3 ✅, `/webhooks/*` M4 ✅ |
| **Budget caps** | Per-campaign caps for Places and Claude, checked before the call, not after | M2 ✅, M3 ✅ ([ADR-0008](decisions/0008-claude-budgets.md)) |
| **Dependencies** | Dependabot, `pnpm audit` in CI, lockfile frozen. New dependency only with a stated reason | M1 ✅ |
| **CI and repo** | Least-privilege workflow permissions (`contents: read`). Branch protection on `main` (PR plus green CI). GitHub secret scanning and push protection on. Actions pinned to a major version | Turn on in GitHub settings now |
| **Data lifecycle** | LGPD export and delete per lead. Suppressions as HMAC. Raw API responses and audit HTML kept 90 days, then pruned by a cron job. WhatsApp conversations are deleted after 180 days without a message. Google Places values expire after 30 days unless another source backs them ([ADR-0004](decisions/0004-google-places-retention.md)). Neon point-in-time restore on (7 days) | M1 ✅, pruning M2 ✅ |
| **Dashboard assistant** | Read-only tools; writes are proposals the operator confirms; never sends outbound. See [assistant.md](assistant.md) | M3 ✅, proposals M4 ✅, insights M5 ✅ |
| **Demo mode** | Separate deployment, separate database, seeded fake data, no credentials at all (startup fails if one is set). Every request that is not a read is refused before any route. See [ADR-0003](decisions/0003-demo-separate-deployment.md) | M5 ✅ |
| **Mailbox (IMAP)** | TLS only, opened read-only, nothing stored but "replied", "bounced" or "opted out". Text from a reply never goes to a model. Errors are stored as a code, not the server's words. Use a mailbox made for prospecting ([ADR-0014](decisions/0014-follow-ups-and-mailbox.md)) | M5 ✅ |
| **Instagram API** | Business Discovery only, for professional accounts. Token sent in a header, never in a URL or a log. Hourly cap below Meta's ([ADR-0012](decisions/0012-instagram-business-discovery.md)) | M5 ✅ |
| **CNPJ files** | Read on the operator's computer as untrusted text. Sole traders, the partners file and accountants' contacts are left out ([ADR-0013](decisions/0013-cnpj-import.md)) | M5 ✅ |

## Before each milestone merges

- Run the `security-review` skill on the branch diff and fix or note each finding in the PR.
- Every new public route has a negative test (bad signature, missing token).
- Every new external call has a timeout, a retry policy and a fixture.
- `.env.example` and the README env table list every new variable.

## If something leaks

1. Set `OUTBOUND_ENABLED=false` and redeploy.
2. Rotate the affected key in the provider console, then `wrangler secret put`.
3. Check the audit log and provider usage for what was used.
4. If lead data was exposed, LGPD requires notifying the ANPD and the affected people within a reasonable time (ANPD guidance: 3 business days). Write down what happened.

## Sources

- LGPD (Lei 13.709/2018): https://www.planalto.gov.br/ccivil_03/_ato2015-2018/2018/lei/l13709.htm
- ANPD incident notification rule, Resolução CD/ANPD nº 15/2024 (3 business days): https://www.legisweb.com.br/legislacao/?id=458235
- OWASP SSRF Prevention Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html
- OWASP CSRF Prevention Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html
- OWASP Top 10 for LLM Applications: https://genai.owasp.org/llm-top-10/
- Meta webhooks and `X-Hub-Signature-256`: https://developers.facebook.com/docs/graph-api/webhooks/getting-started
- WhatsApp Cloud API pricing and customer service window: https://developers.facebook.com/docs/whatsapp/pricing
- Cloudflare Access JWT validation: https://developers.cloudflare.com/cloudflare-one/identity/authorization-cookie/validating-json/
- Google API key restrictions: https://cloud.google.com/docs/authentication/api-keys
