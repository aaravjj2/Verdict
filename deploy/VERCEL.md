# The hosted showcase on Vercel

One container (`Dockerfile.vercel`) and one PostgreSQL database. Each visitor gets a separate synthetic organization.
It ran on Vercel from 25 December 2026 until Vercel paused the account. The public demonstration is now at
<https://verdict-closing-1096516352309.us-east4.run.app> (Google Cloud Run).

## Set up once

Needs a Vercel account. The commands print an address to approve in any browser.

```bash
npx vercel login
npx vercel link                              # creates the project; run it in the repository root
npx vercel integration add neon --environment production --no-env-pull   # PostgreSQL; sets the DATABASE_URL variables
openssl rand -hex 32 | npx vercel env add VIEW_URL_SECRET production
echo 8000 | npx vercel env add PORT production      # the container does not run as root, so not port 80
npx vercel deploy --prod --dry | grep -A3 '"framework"'   # must say Container
npx vercel deploy --prod
```

**Check that the dry run says Container.** `vercel.json` sets it. Without it, a project created before its first upload
counts as "Other", and Vercel then publishes the source files themselves as a website. That happened on the first
attempt, for about three minutes; the files hold no secrets. Removing a deployment or pausing the project needs a person: Vercel
refuses it to a coding agent.

`.vercelignore` is a list of what may be uploaded; everything else stays on your machine. The production address is
public. The container takes its own name from Vercel (`VERCEL_PROJECT_PRODUCTION_URL`) and answers 421 on any other,
so preview addresses do not work. For your own domain set `PUBLIC_ORIGIN` and `TRUSTED_HOSTS`.

## How it differs from your own server

- **The worker runs inside the web container.** When nobody visits, both stop, and so does the database. Queued work
  waits in PostgreSQL and goes on at the next visit. This is on purpose: an always-on worker asks the database for work every
  second, which would keep a free database awake all month and use up its hours.
- **Uploaded files are rows** in `artifact_blob` (`ARTIFACT_STORE=database`), because copies of the container share no disk.
- **The partner sites are separate projects** with only static files (see below). Without `INSURANCE_ORIGIN` and
  `TITLE_ORIGIN` the public agent offers no partners.
- Containers on Vercel are in beta.

## The two partner sites

```bash
uv run python tools/render_deployment.py --public https://VERDICT --insurance https://INSURER --title https://TITLE --out OUT
cp deploy/vercel-partner.json OUT/insurance/vercel.json      # and OUT/title/vercel.json
cd OUT/insurance && npx vercel link && npx vercel deploy --prod      # the same in OUT/title, as another project
```

Then set `INSURANCE_ORIGIN` and `TITLE_ORIGIN` in Verdict's project with `vercel env add` and deploy it again. The three
addresses must be different sites; two `*.vercel.app` names are, although the tool warns about them. Render and deploy
the partners again whenever `peers/` or an address changes. They now run at <https://verdict-insurer-1096516352309.us-east4.run.app> and
<https://verdict-title-1096516352309.us-east4.run.app>.

## What was checked

On Vercel, 25 December 2026: every page, the guided check, approval by a second person, an insurer's answer, the tool connection
for AI reviews, document uploads, the partner sites in both directions, a chat with free AI models, eight new
visitors in separate workspaces (three at once waited under a second, five more at once up to 31 seconds), and a phone
screen. On one machine before that: two copies with no shared disk, frozen for 45 seconds, one copy killed.
Rehearsed on one machine the same day: three copies of the container on a database with 40 connections, 1,800 requests,
90 at a time. On direct connections 223 failed ("too many clients"); through a pooler in transaction mode none did.
That is why the container uses Neon's pooled `DATABASE_URL`, and why migrations lock per transaction.
Not checked: a busy day, and how long the free database lasts.
