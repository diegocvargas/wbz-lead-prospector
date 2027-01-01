# Webcraftz Prospector

Lead generation and qualification for Webcraftz. The full spec is in [CLAUDE.md](CLAUDE.md); runtime LLM prompts are in [prompts/](prompts/).

Plans and decisions: [dashboard](docs/dashboard.md), [assistant](docs/assistant.md), [security baseline](docs/security.md), [portfolio and future product](docs/productization.md), [ADRs](docs/decisions/). The "Source of truth" table in CLAUDE.md says which file owns which fact.

**Status: M6** — import, dedupe and LGPD tools (M1), Google Places discovery and website audit (M2), scoring, first-message drafts, the approval queue, email sending with opt-out, cost tracking and an assistant (M3), plus the WhatsApp agent, call booking, reminders and notifications (M4), and Instagram, CNPJ data, follow-ups, reading of replies, the daily digest, metrics and the public demo (M5), and gamification (M6).

## Layout

```
apps/server/      Hono app: dashboard pages + routes. src/node.ts (local) and src/worker.ts (Cloudflare Workers)
apps/server/demo/ The demo with the CRM (`pnpm demo:crm`), never deployed
packages/core/    Pure logic, no I/O: normalizers, dedupe decision, suppression hashing, CSV column mapping, config
packages/db/      Drizzle schema, SQL migrations, DB clients (node-postgres locally, Neon WebSocket pool on Workers)
prompts/          LLM prompts, loaded at runtime (bundled as text on Workers)
```

Inside `apps/server/src/services/`: `discovery.ts` (campaigns, Places pages), `audit.ts` (website audit), `google.ts` (Places, PageSpeed, cache, budget), `jobs.ts` (queue), `prune.ts` (retention), `scoring.ts`, `drafts.ts` (writing and the approval queue), `outbox.ts` (sending), `suppression.ts` (opt-outs), `crm.ts` (connection to the CRM), `conversations.ts` (WhatsApp inbox), `wa-agent.ts` (the bot), `wa-outbox.ts` (every WhatsApp message), `calendar.ts` and `calls.ts` (booking and reminders), `notify.ts`, `llm.ts` (every Claude call, budgets and cost log), `assistant.ts`, `instagram.ts`, `cnpj.ts`, `follow-ups.ts`, `mailbox.ts` (replies and bounces), `digest.ts`, `metrics.ts`, `demo-seed.ts`, `tick.ts` (what runs every minute). Pure rules live in `packages/core/src/`: `ssrf.ts`, `html-audit.ts`, `findings.ts`, `places.ts`, `reviews.ts`.

## Run locally

Needs Node 22, pnpm 10 and Docker (or any Postgres 16 with `pg_trgm`).

```sh
pnpm install
cp .env.example .env              # then set SUPPRESSION_SECRET: openssl rand -hex 32
pnpm db:up                        # Postgres in Docker on 127.0.0.1:${POSTGRES_PORT} (default 5432)
pnpm db:migrate
pnpm db:seed                      # optional: 20 fake leads (.test domains, no phone numbers) and 2 fake conversations
pnpm dev                          # http://127.0.0.1:8787
```

`.env.example` sets `AUTH_MODE=none`, which is only accepted when `ENVIRONMENT=development`.

To run the Workers build locally, copy `apps/server/.dev.vars.example` to `apps/server/.dev.vars` and run `pnpm dev:worker`. It needs a Neon database URL, because the Neon WebSocket driver cannot talk to a plain local Postgres.

## Tests

```sh
docker compose exec postgres createdb -U postgres prospector_test   # once (or use your own createdb)
pnpm db:migrate:test       # migrates DATABASE_URL_TEST
pnpm test                  # reads DATABASE_URL_TEST from .env
pnpm test:unit             # pure logic only, no database
pnpm lint && pnpm typecheck
```

`.env.example` already has `DATABASE_URL_TEST`; no inline env vars are needed, so the same commands work in PowerShell, cmd and bash.

**Port 5432 already in use** (for example by another Postgres, such as n8n's)? Set `POSTGRES_PORT=5433` in `.env` and use the same port in `DATABASE_URL` and `DATABASE_URL_TEST`, then run `pnpm db:up` again. A "password authentication failed for user postgres" error usually means the URL is reaching a different Postgres than the one from `docker-compose.yml`.

**Windows:** the repo keeps LF line endings (`.gitattributes`), because Biome rejects CRLF. If `pnpm lint` flags every file after cloning, run `git config core.autocrlf false`, then `git rm --cached -r . -q && git reset --hard` (or re-clone).

The database tests truncate every table, so point `DATABASE_URL_TEST` at a disposable database. CI runs lint, typecheck, migrations, all tests and `pnpm audit` against a Postgres service.

## How import and dedupe work

Every import (CSV, paste or the single-lead form) runs in **one transaction**. A failure on any row rolls the whole import back, and the preview is the same code path run as a transaction that is rolled back on purpose. An advisory lock serializes imports.

For each row:

1. Validate with Zod. Bad optional fields (phone, email, CNPJ, URL) are dropped with a warning; a missing company makes the row `invalid`.
2. Normalize: domain (social and link-in-bio hosts never count), phone to E.164 (BR default), CNPJ with check digits, name without accents and legal suffixes.
3. **Opt-out check**: if the email, phone, domain or CNPJ is on the opt-out list, the row is discarded and its data is not stored.
4. Match in the spec's order: domain, phone, CNPJ, fuzzy name + city.
   - Same domain, same or unknown city: **merge**.
   - Same domain, different city: **review** (likely another branch).
   - Same phone, names similar ≥ `phoneNameMinSimilarity` (0.5): **merge**; otherwise **review**.
   - Same CNPJ: **merge**.
   - Same city and niche-stripped name similarity ≥ `fuzzyThreshold`: **review**. Fuzzy matches never merge on their own.
5. Merges only fill empty fields; they never overwrite. Every value is also written to `field_sources` with its source and date.

"Review" creates the lead and queues the pair on the Duplicates page, where you choose:

- **Merge**: the same business; one lead is kept.
- **Same group (branch)**: another unit of the same business. Both leads stay, linked to the group's main lead ([ADR-0006](docs/decisions/0006-lead-groups.md)). Outreach (M3) goes to the main lead only, and an opt-out applies to the whole group. Undo it from the lead page.
- **Not a duplicate**: unrelated businesses.

Name similarity uses pg_trgm's algorithm. `packages/core/src/similarity.ts` reimplements it exactly (tests check it against Postgres's own values), so the decision logic stays pure and testable.

## How discovery and the audit work (M2)

1. **Campaign** (`/campaigns`): a niche as people search it ("clínica odontológica"), a list of cities ("Chapecó, SC"), a query template (`{niche} em {city}`) and a **Places request cap**.
2. **Run** queues one job per city. Each job calls Places **Text Search (New)** for one page (20 results), up to `places.maxPagesPerQuery` pages per city. Before every call the campaign's request counter is incremented in one conditional `UPDATE`; at the cap the job stops and the campaign shows `stopped_budget`. Raising the cap resumes the skipped pages.
3. Each place goes through the **same import pipeline as a CSV row**: validation, opt-out check, dedupe (place_id first, then domain → phone → CNPJ → fuzzy name + city). Closed businesses are skipped.
4. Each new or matched lead gets an **audit job**:
   - No website: a `no_website` finding.
   - Website: fetched through the SSRF-safe fetcher (http(s) on 80/443, public IPs only on every redirect, 5 redirects, 10 s, 2 MB, no cookies). HTML checks: HTTPS, viewport, title/description, H1s, WhatsApp link, online booking, contact form, copyright year, platform (WordPress, WooCommerce, Shopify, Nuvemshop, VTEX, Linx, Tray, Loja Integrada, Wix, Squarespace, custom), chat widget, and 20 internal links checked for 404/5xx.
   - **PageSpeed Insights** (mobile): score, LCP, CLS and INP (INP is real-user data, so small sites often have none).
   - **Google reviews** (Place Details, up to 5 reviews): counted for pain phrases ("demoram para responder", "difícil agendar", ...). Only the counts are kept; text and reviewer names are discarded in memory. Looked up only for places with at least `places.reviewSignalsMinReviews` (10) reviews, and never with the part of the cap that search pages may still need: open and skipped pages, the pages after them and cities not queried yet are reserved first, so finding businesses always comes before reading their reviews.
   - Findings are deterministic rules (`packages/core/src/findings.ts`, thresholds in config), written in Portuguese with the number behind them, e.g. "Site leva 9,2s para carregar no celular (PageSpeed 23/100)." The lead moves `discovered → audited`.
   - What the site itself confirms (name, phone, website, Instagram handle) is recorded in `field_sources` as `website_audit`.
5. **Retention** (daily job, [ADR-0004](docs/decisions/0004-google-places-retention.md)): Google's terms only allow keeping `place_id` indefinitely. Places values (phone, website, address, Maps URL, rating, review count) expire after 30 days unless another source backs them (the site, CNPJ, a manual import). The name is kept as the lead's identifier. Cached API responses expire; audit HTML excerpts are deleted after 90 days.

**Jobs** ([ADR-0005](docs/decisions/0005-jobs-table.md)): the `jobs` table is the source of truth (status, attempts, last error, next run). The queue only carries job ids: Cloudflare Queues in production, an in-process queue locally. Enqueueing is idempotent on a key, a job runs once even if delivered twice, failures retry with backoff (30 s × 4ⁿ, up to 6 h) and become `dead` after `jobs.maxAttempts`. A cron sweep every minute re-sends due jobs and recovers stuck ones. `/jobs` shows all of it, with a retry button.

## How scoring and outreach work (M3)

1. **Score**: when an audit finishes, rules (`packages/core/src/scoring.ts`, points in `scoring-config.ts`) give a fit score and an ability-to-pay score from 0 to 100. Haiku may adjust each by up to ±15 with a written reason. Priority is the weighted mix, and the tier is A, B or C. Without an API key, or over budget, the rules stand alone. The **Scores** tab shows every point.
2. **Draft**: tier A and B leads get a first message per channel they have (email, Instagram DM, LinkedIn note), in two versions with different angles. Only the group's main lead gets drafts. Code checks every text: length, the `wa.me` link with the lead's `[ref:...]` code, no other link except your site, and a warning for any number that is not in the lead's data. A failed check goes back to the model once and is then shown to you.
3. **Approve** (`/approvals`): `A` approve, `E` edit, `R` reject with a reason, `G` regenerate with a note, `J`/`K` next and previous. Your reasons and notes are shown to the model in later drafts.
4. **Send**: an approved email waits in the **Outbox**. Right before it leaves, the app checks again the kill switch, the opt-out list (the whole group), the text, the sending window (weekdays 9h to 18h, São Paulo), the gap (4 min) and the daily cap (20). DMs and LinkedIn notes are never sent by the app: copy the text, send it yourself and press **I sent it**.
5. **Replies and bounces** are read from the mailbox when `IMAP_URL` is set, and otherwise marked by hand in the Outbox. A reply or an opt-out cancels everything else waiting for that lead.
6. **Opt-out**: every email ends with an opt-out line and link (`/o/<signed token>`), and carries the one-click headers of RFC 8058.

### Turn on drafting

Set `ANTHROPIC_API_KEY` and `brand.whatsappNumber` (in `APP_CONFIG`), restart, then use the **Backlog** card on Today to score and draft the leads audited before M3. Default caps are US$3 a day and US$5 per campaign ([ADR-0008](docs/decisions/0008-claude-budgets.md)); set a monthly limit in the Anthropic Console too.

`ANTHROPIC_API_KEY=... pnpm eval:assistant` runs 19 typical questions against the real model on the **test** database. It costs a few cents.

### Turn on sending

Read [ADR-0007](docs/decisions/0007-email-over-smtp.md) before choosing a mailbox: some providers forbid cold email.

1. Create the sender on its own subdomain (`contato@mail.example.com`) and publish SPF, DKIM and DMARC for it.
2. Set `SMTP_URL`, `PUBLIC_BASE_URL` and `brand.senderEmail` (optionally `brand.replyTo`).
3. With Cloudflare Access, add a second Access application for the path `/o/*` with a **Bypass / Everyone** policy, or recipients can't opt out. Test the link in a private window.
4. Approve one draft for a lead with your own address, check the headers and the opt-out, and only then use it for real.
5. Set `OUTBOUND_ENABLED=true`. Set it to `false` and restart (or deploy) to stop at once; approved emails wait in the Outbox.

To try it without real email: `docker compose --profile mail up -d`, `SMTP_URL=smtp://localhost:1025`, and read the messages at http://localhost:8025.

## How the WhatsApp agent works (M4)

1. A lead opens the `wa.me` link of a message and writes. **The app never writes first**: only an incoming message creates a conversation.
2. The `[ref:...]` code, or the phone, finds the lead. Someone unknown becomes a new lead with source `whatsapp`. The lead moves to `replied`, and everything waiting to be sent to it is cancelled.
3. The bot (`prompts/whatsapp-agent.md`) answers with the audit findings as context, asks one question at a time and saves what it learns. A real pain, a service that fits and a near timeline (or the decision maker) make the lead `qualified`.
4. It offers free times from your calendar and books the call: `call_booked`, an event with a meeting link, and reminders 24h and 1h before. The lead can move or cancel the call in the chat.
5. **You take over** in `/conversations` with a button, or just by answering. The bot also hands over by itself when it should ([ADR-0010](docs/decisions/0010-whatsapp-agent.md)).
6. "Pare", "sair" and similar opt the lead out at once and for good.

You are told about new contacts, qualified leads, calls, handoffs and problems on Telegram or by email. `/calls` lists the calls and records what came out of them.

### Turn on WhatsApp

You need a phone number that can be registered on the Cloud API, and the app online with a public `https` address.

1. At [developers.facebook.com](https://developers.facebook.com/apps) create a **Business** app, add **WhatsApp**, and register the number in **API Setup**. Copy the **Phone number ID**.
2. In Meta Business Settings create a **system user**, give it the app and the WhatsApp account, and generate a token that does not expire with `whatsapp_business_messaging`. That is `WHATSAPP_ACCESS_TOKEN`.
3. `WHATSAPP_APP_SECRET` is in the app's **Settings → Basic**. `WHATSAPP_VERIFY_TOKEN` is any random text: `openssl rand -hex 24`.
4. Set the four variables, `ANTHROPIC_API_KEY` and `brand.whatsappNumber`, and restart.
5. With Cloudflare Access, the path `/webhooks/*` needs a **Bypass / Everyone** policy. The signature protects it.
6. In the app's **WhatsApp → Configuration**, set the callback URL to `<PUBLIC_BASE_URL>/webhooks/whatsapp`, paste the verify token, and subscribe to **messages**.
7. Set `OUTBOUND_ENABLED=true`, write to the number from your own phone and have a full conversation, up to a booked call, before any lead does.

**Reminder template** (for reminders outside the 24h window). In WhatsApp Manager create a **Utility** template in Portuguese (BR), for example named `lembrete_conversa`, with this body and one quick reply button, `Remarcar`:

> Oi! Passando para lembrar da nossa conversa: {{1}} (horário de Brasília). O link é {{2}}. Se precisar mudar o horário, é só tocar no botão.

Once approved: `"whatsapp":{"reminderTemplate":{"name":"lembrete_conversa"}}` in `APP_CONFIG`. Without it, those reminders are not sent.

**Cases.** The bot shows only what is in `portfolio`: `"portfolio":[{"service":"website","title":"...","description":"...","url":"https://..."}]`. Services are `website`, `ecommerce` and `automation`.

**Cost.** Meta charges for each message sent, inside the 24h window too, since October 2026 (check the [current price](https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing/non-template-messages/)). The bot has its own Claude cap, `llm.agentDailyBudgetUsd` (US$2 a day). Usage shows both.

### Turn on booking

**Google Calendar** (recommended, [ADR-0011](docs/decisions/0011-call-booking.md)):

1. In Google Cloud, enable the **Google Calendar API** and create an OAuth client of type **Desktop app**.
2. In the OAuth consent screen, add your account and press **Publish app**. While it is in "Testing", the token stops working after 7 days.
3. Put `GOOGLE_CALENDAR_CLIENT_ID` and `GOOGLE_CALENDAR_CLIENT_SECRET` in `.env`, run `pnpm calendar:auth`, open the link and sign in. It prints `GOOGLE_CALENDAR_REFRESH_TOKEN`.
4. Set `"booking":{"provider":"google"}` in `APP_CONFIG`. Days, hours, length, notice and buffer are there too.

**Cal.com**: create an event type and an API key, then set `CAL_API_KEY` and `"booking":{"provider":"cal","calEventTypeId":123}`. The email field of the event type must be optional, because the lead may not give one.

Without either, the bot asks which times suit the lead and hands over to you.

### Turn on notifications

- **Telegram**: create a bot with [@BotFather](https://t.me/BotFather), send it any message, and read your chat id at `https://api.telegram.org/bot<token>/getUpdates`. Set `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` and `"notifications":{"channel":"telegram"}`.
- **Email**: `"notifications":{"channel":"email","email":"you@example.com"}`. It uses the mailbox of `SMTP_URL`.

Press **Send a test** in Settings. `notifications.events` chooses what you hear about. Notifications carry the business name, a reason and a link, never the conversation.

## Instagram, CNPJ, follow-ups, digest and metrics (M5)

Each part is off until its settings exist, and the rest works without it.

### Turn on Instagram

Uses only Meta's official Business Discovery ([ADR-0012](docs/decisions/0012-instagram-business-discovery.md)). It reads public business and creator profiles.

1. Your Instagram must be a **professional** account (Business or Creator) linked to a **Facebook Page**.
2. In the Meta app used for WhatsApp (or a new Business app), add **Instagram → API setup with Facebook login**.
3. In Meta Business Settings, give the system user the Page and the app, and generate a token that does not expire with `instagram_basic`, `instagram_manage_insights`, `pages_read_engagement` and `pages_show_list`. That is `INSTAGRAM_ACCESS_TOKEN`. For accounts that are not yours, Meta may ask for App Review of these permissions; it says so with a permission error.
4. In the [Graph API Explorer](https://developers.facebook.com/tools/explorer/), `me/accounts?fields=instagram_business_account` shows the id for `INSTAGRAM_USER_ID` (a number, not the handle).

New audits then read the profile found on the lead's site. The **Audit** tab of a lead adds a handle or reads one again.

### Import CNPJ data

On `/cnpj` create a selection (niche, CNAE codes, cities), download one month of the [open data](https://www.gov.br/receitafederal/dados) into a folder, and run it on your computer, with `DATABASE_URL` pointing at the app's database:

```sh
pnpm cnpj:import C:/Downloads/2026-12        # the folder's name says the month, or use --month=2026-12
```

Sole traders and MEIs are left out, because their data is personal ([ADR-0013](docs/decisions/0013-cnpj-import.md)). It also fills in age, size and activity of the leads whose CNPJ is known.

### Turn on reading replies

Set `IMAP_URL=imaps://user:password@imap.example.com:993` (URL-encode the user and password) for the mailbox that gets the replies: `brand.replyTo`, or `brand.senderEmail` without one. Every 5 minutes the app marks replies, bounces and requests to stop. It changes nothing in the mailbox and stores no text ([ADR-0014](docs/decisions/0014-follow-ups-and-mailbox.md)). Settings shows whether the last read worked.

### Follow-ups

On day 4 and day 10 after the first message, a lead that did not answer gets a new draft in the **Approval queue**, never a message by itself. A reply, a bounce, an opt-out or a stage you changed ends the sequence. `"outreach":{"followUps":{"days":[]}}` in `APP_CONFIG` turns them off.

### Daily digest

At 8:00 (São Paulo) you get today's calls, who is waiting, new replies, drafts to review, new A leads and problems, on the channel of [Turn on notifications](#turn-on-notifications). `notifications.digestHour` changes the hour, and leaving `daily_digest` out of `notifications.events` turns it off. Reaching a budget cap is told right away.

### Metrics

`/metrics` shows the funnel, reply rate by niche, channel, version and follow-up, calls per week and cost per qualified lead. [ADR-0015](docs/decisions/0015-metrics-definitions.md) says how each number is counted. The assistant answers from the same numbers.

### Progress (gamification)

`/progress` shows your level, weekly goal, streak and badges, computed from what already happened. Results (replies, calls, deals) are worth the most, good habits a little, and sending nothing. [ADR-0016](docs/decisions/0016-gamification.md) has the rules. Change them under `gamification` in `APP_CONFIG`, or turn it off with `"gamification":{"enabled":false}`.

### Public demo

`ENVIRONMENT=demo` runs the same app read-only, with invented data, for the portfolio ([ADR-0003](docs/decisions/0003-demo-separate-deployment.md)). It needs **a database of its own** and refuses to start with any key set. To see it locally:

```sh
docker compose exec postgres createdb -U postgres prospector_demo
```

Then point `DATABASE_URL` at `prospector_demo`, set `ENVIRONMENT=demo`, `AUTH_MODE=none`, `OUTBOUND_ENABLED=false` and `SUPPRESSION_SECRET` in `.env`, comment out every key and `PUBLIC_BASE_URL` if it names the real app, and run `pnpm db:migrate`, `pnpm db:seed --demo` and `pnpm dev`. The data renews itself every day.

To publish it: create a second Neon project, migrate it, then from `apps/server`:

```sh
npx wrangler secret put DATABASE_URL --env demo        # the demo's database, never the real one
npx wrangler secret put SUPPRESSION_SECRET --env demo  # a new one
npx wrangler deploy --env demo
```

The data appears after the first night. To have it at once, run `pnpm db:seed --demo` with the demo's `DATABASE_URL`.

Give the Worker the hostname `demo.<your domain>`, with no Cloudflare Access in front. The page that embeds it uses `<iframe src="https://demo.<your domain>/" title="...">`, and must be on the site in `brand.websiteUrl`.

### Google API key and cost

Create one key in Google Cloud with **Places API (New)** and **PageSpeed Insights API** enabled, restricted to those two APIs (and to your server's IP if it is fixed). Set it as `GOOGLE_API_KEY`. Without it, campaigns can be created but not run, and audits skip PageSpeed and reviews.

Text Search with phone, website and rating fields is billed as Text Search Enterprise, and review text as Place Details Enterprise + Atmosphere. Google gives a free monthly allowance per SKU (check the current numbers in the Google Maps Platform pricing page). The campaign screen shows the **list-price** estimate (`places.textSearchCostUsd`, `places.placeDetailsCostUsd`), without subtracting the free allowance. A 3-city campaign costs at most 3 × 3 pages + 1 Place Details per lead, which the default cap of 100 covers. Responses are cached 30 days, so re-running a campaign does not bill twice. PageSpeed Insights is free.

## Connect the CRM

Optional. Links this app to [wbzcrm](https://github.com/diegocdevargas/wbzcrm) ([ADR-0009](docs/decisions/0009-crm-connection.md)). Without the settings below, nothing is sent or read.

1. In the CRM, **Settings → API tokens**: create a token with `leads:read`, `leads:write` and `deals:read`.
2. Set `CRM_BASE_URL` (its origin) and `CRM_API_TOKEN` here, restart, and press **Test connection** on `/crm`.
3. In the CRM, **Settings → Webhooks**: add `<PUBLIC_BASE_URL>/webhooks/crm`, copy the secret (`whsec_...`) into `CRM_WEBHOOK_SECRET`, and restart.
4. With Cloudflare Access, add the path `/webhooks/*` with a **Bypass / Everyone** policy, like `/o/*`.

What happens then:

- **Leads go to the CRM** when they reach `replied` or later (`crm.autoPushStages`), within a minute, and again whenever they change. **Send to the CRM** on the lead page sends an earlier one. Branches are not sent; their main lead is.
- **Deals come back**: moving a deal in the CRM moves the lead here. From the proposal on, the CRM decides the stage.
- **Opt-outs go both ways.** Every `crm.pullMinutes` (10) the app also reads the CRM's opt-out list and deals, so a lost webhook is caught, and clients added by hand in the CRM are never prospected after they opt out. Opt-outs recorded here are sent as hashes, which blocks those clients there too.
- **Anonymizing a client in the CRM deletes the lead here** and keeps it on the opt-out list, by webhook or at the next reading.
- A phone or website that only Google gave us is not sent (Google's terms, ADR-0004). Neither is the written reason of the score.
- `/crm` lists what is stuck: possible duplicates to sort out in the CRM, refused leads and failed calls.

## Demo with the CRM

One command walks through both systems with five invented businesses: audit and score, a draft that is approved and sent, a WhatsApp conversation that books a call, the lead in the CRM's pipeline, the sale, and an opt-out made in the CRM. It checks each step, so it is also an end-to-end test of the connection.

```sh
# in the wbzcrm folder
make setup                        # the first time
make up && make fresh             # every time: the demo sells one client and blocks another, and that can't be undone

# in this folder, with Postgres running (pnpm db:up) and DATABASE_URL in .env
pnpm demo:crm                     # check the steps
pnpm demo:crm --headed            # and watch the browser
pnpm demo:crm --video demo.mp4    # and film it (needs ffmpeg)
```

- **`make fresh` erases the local CRM's data.** Only use a CRM that has nothing but its seed.
- It uses the installed Google Chrome. For another Chromium, set `DEMO_BROWSER` to its path. `--crm http://localhost:8081` points to a CRM on another port.
- The Prospector runs on port 8790 with a database of its own, `prospector_crm_demo`, which is made again on every run. Your database is not touched.
- Claude, WhatsApp, Google Calendar and the mail server are faked inside the demo (`apps/server/demo/outside.ts`), and any other address fails. Nothing leaves the computer and nothing is spent. The rest is the real code of both systems.
- The CRM never sends webhooks to a private address, so here the results come back through **Sync now**, which reads the CRM's API. It is what the app does every 10 minutes when a webhook is lost.

## Configuration

Non-secret tunables live in `packages/core/src/config.ts` with defaults: model names, dedupe thresholds, niche stopwords and import limits. Override any of them with the `APP_CONFIG` env var as JSON, e.g. `APP_CONFIG={"dedupe":{"fuzzyThreshold":0.7}}`.

| Env var | Purpose |
| --- | --- |
| `DATABASE_URL` | Postgres URL. On Workers it must be a Neon URL (WebSocket pool, so transactions work). |
| `SUPPRESSION_SECRET` | 32+ chars. Keys the opt-out hashes. **Never rotate it**: rotating orphans every existing opt-out. |
| `ENVIRONMENT` | `development`, `test`, `production` (default) or `demo` (public, read-only, invented data, no keys). |
| `AUTH_MODE` | `access` (default), `basic`, or `none` (development and the demo only). |
| `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD` | Cloudflare Access team domain and application audience tag. |
| `BASIC_AUTH_USER`, `BASIC_AUTH_PASSWORD` | For `AUTH_MODE=basic` (password 12+ chars). |
| `APP_CONFIG` | Optional JSON overrides, see above. |
| `GOOGLE_API_KEY` | Optional. One key restricted to Places API (New) + PageSpeed Insights. Without it, discovery is off. |
| `ANTHROPIC_API_KEY` | Optional. Without it, scoring uses rules only, and drafts and the assistant are off. |
| `OUTBOUND_ENABLED` | Kill switch, default `false`. No email or WhatsApp message leaves unless it is `true`. |
| `SMTP_URL` | Optional. Mailbox for approved emails (`smtps://user:password@host:465`). A secret. |
| `IMAP_URL` | Optional. The same mailbox, to read replies and bounces (`imaps://user:password@host:993`). A secret. |
| `INSTAGRAM_ACCESS_TOKEN`, `INSTAGRAM_USER_ID` | Optional, together. Reads public business profiles through Business Discovery. |
| `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN` | Optional, all four together. Without them, `/webhooks/whatsapp` does not exist. |
| `GOOGLE_CALENDAR_CLIENT_ID`, `GOOGLE_CALENDAR_CLIENT_SECRET`, `GOOGLE_CALENDAR_REFRESH_TOKEN` | Optional, together. Booking on Google Calendar. |
| `CAL_API_KEY` | Optional. Booking on Cal.com. |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | Optional, together. Notifications to you. |
| `CRM_BASE_URL`, `CRM_API_TOKEN` | Optional, together. Origin of the CRM (`https` in production) and its API token. |
| `CRM_WEBHOOK_SECRET` | Optional. Signing secret of the CRM's webhook. Without it, `/webhooks/crm` does not exist. |
| `PUBLIC_BASE_URL` | Origin of the opt-out links and of the links in notifications. Required to send; `https` in production. |

The app validates its env at startup and refuses to run half-configured. For example, it rejects production without auth, a short secret, or Access mode without its settings.

## Deploy (Cloudflare Workers)

1. Create a Neon project and run `DATABASE_URL=<neon url> pnpm db:migrate`.
2. In Cloudflare Zero Trust, create an Access application for the Worker's hostname, allow only your email, and copy its **Audience (AUD) tag**.
3. Set `CF_ACCESS_TEAM_DOMAIN` in `apps/server/wrangler.toml`, then:
   ```sh
   cd apps/server
   npx wrangler secret put DATABASE_URL
   npx wrangler secret put SUPPRESSION_SECRET
   npx wrangler secret put CF_ACCESS_AUD
   npx wrangler secret put GOOGLE_API_KEY
   npx wrangler secret put ANTHROPIC_API_KEY   # optional
   npx wrangler secret put SMTP_URL            # optional; the IMAP, Instagram, WhatsApp, calendar, Telegram and CRM secrets too
   npx wrangler queues create wbz-jobs
   npx wrangler queues create wbz-live
   pnpm deploy
   ```
4. Turn off the `workers.dev` route or leave it: requests without a valid Access JWT get 401 either way.

Hyperdrive can replace the Neon WebSocket pool later; `wrangler.toml` has the binding commented out.

`wrangler.toml` binds the `JOBS` queue, a second one for urgent work (`JOBS_LIVE`: WhatsApp replies and notifications, which must not wait behind audits) and two cron triggers: every minute (job sweep, mailbox, follow-ups, digest) and 06:00 UTC (retention). The audit parses HTML, which needs more CPU than the Workers Free plan's 10 ms per invocation, so production needs **Workers Paid** (US$5/month). Locally, `pnpm dev` runs jobs in-process with the same sweep and retention schedule, at no cost.

## Security and privacy notes

- **Auth fails closed.** In production the Worker verifies the Cloudflare Access JWT (signature via Access JWKS, issuer, audience), not just its presence. Only `/healthz`, the opt-out links (`/o/*`, signed token) and `/webhooks/*` (signed body) are public.
- **CSRF**: form posts must come from the same origin (Hono `csrf`). Every page is server-rendered with escaped output. A strict CSP (`default-src 'none'`, no inline scripts or styles) is set, along with `frame-ancestors 'none'`, `Cache-Control: no-store` and HSTS in production.
- **Inputs**: Zod-validated forms and query strings. Request size limits are 64 KB, or 5 MB plus 5,000 rows for imports. Malformed ids return 404, and only `http(s)` URLs are stored or linked.
- **SSRF**: the audit fetcher only reaches public addresses (checked after DNS and on every redirect). Residual risk: the runtime resolves DNS again when connecting, so DNS rebinding is not fully covered; on Workers outbound traffic cannot reach a private network anyway.
- **Logs** hold method, path (no query string), status and timing. Request bodies and row data are never logged.
- **LGPD**:
  - Only business contact data is stored, with the source and date of every field.
  - Each lead page can export everything stored about it as JSON, or delete it. Deleting removes its raw import rows too, and by default adds its keys to the opt-out list.
  - Opt-outs are HMAC hashes, so the list can match values but cannot be read back.
  - Adding an opt-out moves matching existing leads to `opted_out` straight away.
