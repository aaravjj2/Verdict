# Known limitations

Read this before relying on Verdict. Last checked against the code and test runs on 2026-12-24.

## What it is not

* **The bill check covers fee limits only.** It applies 12 CFR 1026.19(e)(3) to the figures and fee kinds a person
  chooses. The `/check/` page can prefill fees from supported text PDFs. The check cannot tell whether a revised
  estimate was justified, and no lawyer has reviewed it. Figures typed into the agent's chat also go to the AI model;
  the `/check/` page uses no model. **Ask the agent about this bill** hands the checked figures to the agent page as
  private context: the model is told only which limits were broken, by how much and what is owed. Anything you type
  in the chat yourself still goes to the model.
* **Not for real closings.** Synthetic data only. `release_allowed` is false in every code path: nothing is
  delivered to a borrower, no money moves and no outside system is told to act.
* **Not legal approval.** The arithmetic is real. The rules it applies (`demo-fixed-v1`: which fees may rise, the
  10% group, the debt-to-income threshold) are a small fixture that no lawyer has reviewed.
  The APR check allows 0.125 points, and also treats as accurate an APR that follows from a disclosed finance charge
  that counts as accurate (12 CFR 1026.22(a)(4) and (5)).
* **No scanned documents.** Verdict reads JSON exports, its own text PDFs and one standard Loan Estimate and Closing
  Disclosure text layout. A scan, or a PDF it does not recognise, is kept as evidence for a person and changes no figure.
* **Not built:** email, payments, connections to lenders' or vendors' systems, e-signature, document delivery, mobile
  apps, translations.

## The public agent

* **Three AI models have been tried, none through hosted Otari.** On 30 December 2026 NVIDIA's Nemotron and DeepSeek
  answered the same questions in a test that redirected the page's model requests to them. Visitors get Kilo's free
  service, which needs no key; the chat has answered through it since 25 December. The page asks for one fast model while Kilo offers it, and else lets
  Kilo choose; an answer then took up to 85 seconds. Answers differ from one time to the next, and one of them named a
  wrong amount, which the page marked. Kilo allows
  about 200 requests an hour from one internet connection; one question uses about seven. Paid plans have
  not been tried. The guided check needs no model.
* **The check of amounts has limits.** Under each answer, `/agent/` says whether every dollar amount and decimal rate is
  in a record the chat has read. It cannot tell whether the sentence around a true amount is right, for example if it
  names the wrong case. It does warn when an answer plainly says the buyer owes money that the lender owes the buyer, or
  that the finance charge error is money owed to the buyer, but it misses other wordings of these mistakes. It does not read whole percentages, dates, counts or amounts written in words. The Evidence
  Review in the workspace has the same check, but its downloaded JSON does not carry the warnings, and its warning about
  approvals only knows common English wordings. The partner sites do not have this check.
* **The partner companies are simulated.** Harborline Insurance and Keystone Title & Escrow are separate sites with
  their own agents, but both are part of this project.
* **What is sent to a partner is partly an instruction.** The page enforces consent for every contact and removes
  partner actions that write. That the question contains no case details is an instruction to the model; the visitor
  sees the first 140 characters before agreeing.
* **On a hosted copy** the public agent reads one shared set of cases, so a visitor's own approval does not appear there.
  Partner contact is off unless both partner sites are hosted too; the container setup can serve them (`--profile partners`).
* **An assisted closing run can act for at most one hour.** If the insurer or the approver answers later, the panel says
  the run has ended and the closing specialist starts a new one. Requests and proposals already sent stay as they are.

## What has been tested

| Area | Tested | Not tested |
| --- | --- | --- |
| Browsers | On Linux, desktop and phone sizes: Chromium, Firefox 162, and WebKit 27.2, the engine Safari uses | Apple's own Safari, a real phone, the 3D introduction in Firefox or on a real graphics card (without 3D support a visitor gets the main page instead) |
| Database | SQLite and PostgreSQL 16, full Python suite on both | Any other version |
| Hosted setup | The container setup on one machine: read-only files, two API processes, a worker, PostgreSQL, the proxy with a locally made certificate, both partner sites. On Vercel, at a public address: the pages, the guided check, the insurer, approval by a second person, the tool connection, document uploads, a phone-sized screen. The partner sites at their own addresses, asked by a visitor and by a free AI model, and asking back | A busy day |
| Load and time | 40 visitors starting at once: all were ready within 55 seconds. Four days on a clock moved forward hour by hour: the public cases stayed complete. PostgreSQL, the worker and the API restarted one at a time under a visitor: each came back by itself | More than 40 at once, or days of real use. Nothing is deleted: the database grows by a few MB a day even without visitors |
| Storage and backup | Files on local disk; backup, restore and going back to an earlier build in containers; `deploy/backup.sh` against a local S3 stand-in | A real S3 provider, uploaded documents kept in S3, backups of the document volume |

This version is at <https://verdict-closing-1096516352309.us-east4.run.app> (Google Cloud Run) since 27 December 2026. Checked there: the insurer's
answer, correction and two approvals; both partner sites answering after consent; the opening film on a desktop and a
phone size. Not checked there: the AI coordinator writing through a partner's own window. Eight workspaces are kept
ready; visitors beyond that wait while theirs is prepared. One internet connection can also start only six visits a
minute: of eight from one connection on 28 December, six were in within a second and two after a minute.
The service stops when idle, so the first visit after a quiet spell is slower.
One internet connection can open 30 workspaces an hour (240 for everyone together); after that the page says the
demonstration is busy and tries again by itself.

## Running it

* **`APP_ENV=production` runs only the guided showcase or the demo.** The invite-only workspace refuses to start in
  that mode; it runs as `APP_ENV=local`.
* **SQLite is for one machine.** Use PostgreSQL for more than one server.
* **Overview and Tasks read at most 500 cases.** They choose the most urgent ones from those; in an organization with
  more, some are left out without a note. Loans loads the rest on request, and Activity says when its list is cut.

## Accounts

* People sign in with an invitation code and then a passphrase. There is no multi-factor sign-in, single sign-on,
  password reset or email.
* Organizations are kept apart by the server's own checks, which are tested, not by the database itself.

## The audit record

* **It shows tampering; it does not prevent it.** The chain reveals a changed or missing entry. Nothing outside this
  database vouches for it, so someone who could rewrite the whole database could rebuild it.
