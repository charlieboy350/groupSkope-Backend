# GroupSkope — Backend (API)

Express + TypeScript API for GroupSkope: auth, WhatsApp (Baileys linked-device), groups, inbox,
campaigns (with scheduler), tickets, automations, billing, voice-to-text. PostgreSQL via Knex.
**Deploys to AWS EC2** (Node + PM2 behind Nginx). The web app lives in a separate repo (`groupskope-frontend`).

## Local development
```bash
cp .env.example .env          # DATABASE_URL, JWT_SECRET, WHATSAPP_PROVIDER=baileys for real WhatsApp
npm install
npm run db:up                 # local Postgres 16 via docker compose
npm run db:migrate
npm run db:seed               # optional demo data: owner@demo.test / demo1234
npm run dev                   # http://localhost:4000  (GET /health)
```

## Environment
See `.env.example` for every variable. The ones that matter in production:

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Postgres (AWS RDS) connection string |
| `JWT_SECRET` | long random string — **change it** |
| `CORS_ORIGIN` | your frontend URL(s), comma-separated, e.g. `https://groupskope.vercel.app,https://app.groupskope.com` |
| `WHATSAPP_PROVIDER` | `baileys` for real WhatsApp (`mock` for demos) |
| `WA_AUTH_DIR` / `WA_MEDIA_DIR` | where WhatsApp sessions / media are stored — put them on a persistent disk |
| `SUPERADMIN_EMAILS` | platform-owner emails that can open `/admin` |
| `STT_API_KEY` (+ `STT_BASE_URL`, `STT_MODEL`) | voice-note transcription (OpenAI or Groq) |
| `LLM_PROVIDER` | `bedrock` (Claude on AWS Bedrock, recommended) or `anthropic` (needs `LLM_API_KEY`); empty = free demo mode |
| `LLM_PRICE_*_PER_MTOK` | what Claude costs you per million tokens — used to charge each workspace's AI wallet |
| `AI_MARKUP_PERCENT`, `PADDLE_TOPUP_PRICES` | AI wallet: 1% profit after Paddle fees; one-time top-up packs |
| `INTEGRATIONS_SECRET` | encrypts Slack/ClickUp/Jira tokens stored per workspace (defaults to `JWT_SECRET`) |
| `PADDLE_*` | monthly subscriptions via Paddle — see **Payments (Paddle)** below |

## Payments (Paddle)
GroupSkope bills **monthly subscriptions** (Core $20, Pro $30) through [Paddle](https://www.paddle.com),
a merchant of record: Paddle runs checkout, charges the card every month, retries failed payments,
collects global VAT/sales tax, emails receipts and pays you out. Until the `PADDLE_*` keys are set,
billing runs in **offline mode** (plan changes are recorded, nobody is charged).

**1. Sandbox first** — create a free account at <https://sandbox-vendors.paddle.com> (test cards, no real money).

**2. Products & prices** — Catalog → Products → *New product* "GroupSkope Core" with a **recurring monthly**
price of **$20**, and "GroupSkope Pro" at **$30/month**. Copy each price id (`pri_…`).

**3. Keys** — Developer tools → Authentication:
- **API key** → `PADDLE_API_KEY` (server only, keep secret)
- **Client-side token** → `PADDLE_CLIENT_TOKEN` (public, used by the checkout in the browser)

**4. Webhook** — Developer tools → Notifications → *New destination*:
- URL: `https://api.yourdomain.com/api/billing/paddle/webhook` (must be public HTTPS; for local testing use a tunnel such as `cloudflared tunnel --url http://localhost:4000`)
- Events: `subscription.created`, `subscription.activated`, `subscription.updated`, `subscription.canceled`,
  `subscription.past_due`, `transaction.completed`, `transaction.payment_failed`
- Copy the **secret key** → `PADDLE_WEBHOOK_SECRET`

**5. Default payment link** — Checkout → Checkout settings: set it to your frontend URL (Paddle requires one before checkout opens).

**6. `.env`** then restart the API:
```
PADDLE_ENV=sandbox
PADDLE_API_KEY=…
PADDLE_CLIENT_TOKEN=test_…
PADDLE_WEBHOOK_SECRET=pdl_ntfset_…
PADDLE_PRICE_CORE=pri_…
PADDLE_PRICE_PRO=pri_…
```
Test in Settings → Billing → *Subscribe* with card `4242 4242 4242 4242`, any future expiry, any CVC.

**7. Go live** — repeat steps 2–5 in the live dashboard (<https://vendors.paddle.com>) after Paddle approves your
account/website, set `PADDLE_ENV=production` with the live keys and price ids, restart.

How it works: checkout opens in the browser with the org id as `custom_data`; Paddle's webhook (signature-verified,
idempotent on event id) creates/updates the subscription, plan, renewal date and billing history. Upgrades/downgrades
are prorated immediately; cancellations take effect at the end of the paid month; the customer portal handles cards and invoices.

## Pro features (how they behave)
- **AI robot** (`src/services/ai/AiAgent.ts`, `src/services/automationEngine.ts`): Claude answers group questions only from the
  workspace knowledge base, returns structured output (`should_reply`, `answer`, `handoff`, `confidence`), stays quiet on small talk,
  hands off (label `needs-human` + optional ticket) when unsure / upset customer / refunds, and pauses for 3 min after a teammate replies.
  Default mode is **suggest-only** (draft appears under the message in Chats); "Reply automatically" must be switched on per workspace.
  Customer text is escaped and treated as data in the prompt.
- **Keyword rules**: Create ticket (priority → SLA), Reply in group (with `{{name}}`/`{{group}}`/`{{business}}`, 10-min cooldown per group),
  Assign to teammate, Flag. Only in selected groups, only for inbound messages, only on the Pro plan.
- **Integrations** (`src/services/integrations`): Slack (incoming webhook or bot token), ClickUp (task in a list), Jira Cloud (issue in a project).
  Tokens are AES-256-GCM encrypted in `integration_configs` and only ever shown masked. "Send every new ticket automatically" syncs new tickets;
  each ticket keeps a link per tool.

## AI wallet (prepaid AI usage)
Plans are **Core $20 / Pro $30 a month**. AI usage is **not** included: each workspace tops up a prepaid wallet, and every
Claude reply, robot test and voice-note transcript is charged from it at the model's real cost (`src/services/wallet.ts`).
When the balance drops below `WALLET_MIN_BALANCE_USD` ($0.05, enough for the largest single reply) the AI pauses — the
rest of the app keeps working — so you are never billed for AI you haven't been paid for.

- **Profit = 1% after fees.** Credit per top-up = (amount paid − Paddle's fee) ÷ 1.01, using the real fee Paddle reports in
  the webhook. Example: $10 → Paddle keeps ~$1.00 → **$8.91** of AI usage; you keep $0.09 (1%).
- **Top-up packs:** in Paddle, create a product "GroupSkope AI credits" with **one-time** prices ($10 / $25 / $50) and set
  `PADDLE_TOPUP_PRICES=pri_a:10,pri_b:25,pri_c:50`. Each Paddle transaction can only credit once (webhook retries are safe).
- **Prices you pay:** set `LLM_PRICE_INPUT/OUTPUT/CACHE_READ/CACHE_WRITE_PER_MTOK` to your provider's prices (Bedrock: the AWS
  pricing page for your region; regional endpoints are 10% above global). If these are too low you lose money on AI.
- Ledger: `wallet_transactions` (tokens, model, cost per call). Platform admin can credit or debit a workspace:
  `POST /api/admin/orgs/:id/wallet {amountUsd, reason}`. In development without Paddle, Billing shows "Add $5 test credit".

## AWS setup (Bedrock for Claude + EC2)
1. **Account hygiene** (once): turn on MFA for the root user, create an admin user in IAM Identity Center and stop using root,
   and add a monthly **AWS Budget** with email alerts.
2. **Pick a region** close to your server, e.g. `us-east-1` (most capacity) or `ap-south-1` (Mumbai). Use the same region for EC2.
3. **Bedrock model access:** Bedrock console → *Model access* → request **Claude Opus 5.5** (`anthropic.claude-opus-5-5`).
   Opus 5.5 needs approval; Claude Sonnet 5 (`anthropic.claude-sonnet-5`) is open immediately if you need something meanwhile
   (then set `LLM_MODEL` and its `LLM_PRICE_*`).
4. **IAM policy** `GroupSkopeBedrock`:
   ```json
   { "Version": "2012-10-17",
     "Statement": [{ "Effect": "Allow", "Action": "bedrock-mantle:CreateInference", "Resource": "*" }] }
   ```
   Narrow `Resource` to the Claude model ARNs once you can see them in the console.
5. **IAM role for EC2** `groupskope-api` (trusted entity: EC2) with that policy → attach it to the instance. The API then
   authenticates to Bedrock with the instance role — no keys in `.env`.
6. **Local development:** sign in with `aws configure sso` (AWS CLI) or put short-lived keys in your shell
   (`AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_SESSION_TOKEN`) — never commit them.
7. `.env`: `LLM_PROVIDER=bedrock`, `AWS_REGION=<region>`, prices from the Bedrock pricing page. Restart and use
   Automations → *Test the robot*.

## Database on AWS RDS / Aurora
- Same region **and VPC** as the EC2 server. **Public access: No.** RDS security group: allow **5432 only from the EC2
  server's security group** (not from 0.0.0.0/0). Run migrations from the EC2 server, not from your laptop.
- The app signs in with the **master password** (Secrets Manager → your DB secret → *Retrieve secret value* if RDS manages
  it). The `generate-db-auth-token` snippet in the RDS console is IAM auth for manual `psql`; its tokens expire after
  15 minutes, so the API doesn't use it.
- On the server, download Amazon's CA bundle once and point `DB_SSL_CA` at it:
  `sudo curl -fsSL https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem -o /etc/ssl/certs/rds-global-bundle.pem`
- Create the app database once: `psql "host=<endpoint> user=postgres sslmode=require" -c "CREATE DATABASE groupskope;"`,
  then `npm run db:migrate`.
- Cost check: Aurora's smallest always-on setup is roughly $45–60/month before storage; plain **RDS for PostgreSQL**
  `db.t4g.micro`, single-AZ, is far cheaper for an early-stage app.

## Deploy to EC2 (scripted)
Env files (all gitignored): `.env` = your Mac with local Docker Postgres, `.env.production` = the server,
`.env.live` = your Mac on the **live** database. The app picks the file from `NODE_ENV` — nothing is edited on the server.

**First time** — fill `DB_PASSWORD` in `.env.production`, then from the backend folder on your Mac:
```bash
scp -i ~/path/key.pem deploy/setup-ec2.sh .env.production ubuntu@<server-ip>:~/
ssh -i ~/path/key.pem ubuntu@<server-ip> 'bash ~/setup-ec2.sh api.yourdomain.com you@yourdomain.com'
```
`deploy/setup-ec2.sh` installs Node 22, PM2, Nginx and Certbot, adds 2 GB swap, creates `/var/lib/groupskope`,
downloads the Amazon RDS certificate, asks you to add a read-only **deploy key** to this GitHub repo, clones + builds,
runs migrations, starts PM2 (auto-start on reboot), configures Nginx and — once `api.yourdomain.com` points at the
server's Elastic IP — HTTPS. It's safe to re-run (e.g. after fixing DNS).

**Every release:** `git push`, then `ssh … 'bash ~/groupskope-backend/deploy/update.sh'` (pull, build, migrate, reload, health check).
Changed `.env.production`? `scp` it to `~/groupskope-backend/` and run `pm2 restart groupskope-api` on the server.

## Local development on the live database
```bash
npm run db:tunnel      # terminal 1: localhost:5433 → EC2 → RDS (needs TUNNEL_HOST + TUNNEL_SSH_KEY in .env.live)
npm run dev:live       # terminal 2: API on :4000 against LIVE data (frontend: npm run dev as usual)
```
The database stays private (only reachable through the server), TLS is still verified against the RDS certificate
(`DB_SSL_SERVERNAME`). Guards in this mode: **WhatsApp is read-only** (`WHATSAPP_PROVIDER=disabled` — no second
connection to your number, no sends, no fake outbound rows) and **background jobs are off** (`DISABLE_BACKGROUND_JOBS=1` —
the server alone reconnects WhatsApp and sends scheduled campaigns). AI runs in demo mode locally.
Everything you do in the UI changes real data — create test workspaces rather than editing customers'.

### WhatsApp sessions — important for production
- Linked WhatsApp sessions live on disk (`WA_AUTH_DIR`, default `./.wa-auth`). If that folder is lost,
  every customer has to scan the QR again. Keep it on the instance's EBS volume (or a mounted path) and back it up.
- Sessions are held in memory by the process: run **one** API instance (`instances: 1` in
  `ecosystem.config.js`). Don't scale horizontally without moving sessions to a shared store first.
- On boot the API reconnects every linked number automatically and starts the campaign scheduler.

## Layout
```
src/index.ts              app + CORS + boot (session restore, campaign scheduler)
src/routes/               auth, organizations, whatsapp, groups, messages, campaigns, tickets,
                          automations, integrations, billing, admin
src/services/whatsapp/    BaileysProvider (real), MockProvider (demo)
src/services/             campaignProcessor, transcription, automationEngine, ai, integrations
src/shared.ts             plans, feature flags, types — mirrored in the frontend repo (lib/shared.ts)
migrations/ seeds/        Knex schema + demo data
ecosystem.config.js       PM2
docker-compose.yml        local Postgres
```
