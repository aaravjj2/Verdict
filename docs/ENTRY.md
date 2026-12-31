# Entry text

One block per form field. Paste, then edit into your own voice. Check the form's own questions and limits.

## Project name

Verdict

## Tagline

Did your closing costs go up more than allowed? Find out, get the letter, and ask agents what happens next.

## Links

* Site URL (give this one first): <https://verdict-closing-1096516352309.us-east4.run.app/agent/>
* Buyer's front page: <https://verdict-closing-1096516352309.us-east4.run.app/>
* Code (MIT): <https://github.com/aaravjj2/Verdict>
* Video: _add your YouTube link_

## The problem

Days before a home closing, a buyer gets the final bill. US rules (12 CFR 1026.19(e)(3)) limit which closing costs may
rise from the estimate, and by how much. But a buyer has to know the rule, compare two dense forms and do the sums.
The Consumer Financial Protection Bureau has [reported](https://ConsumerFinance.gov/documents/5386/201709_cfpb_Supervisory-Highlights_Issue-16.pdf)
(Supervisory Highlights, Issue 16, pages 18-19) buyers charged above those limits.

## What it does

Start at the [front page](https://verdict-closing-1096516352309.us-east4.run.app/). Upload your two forms or type the
fees, or try the sample. Verdict shows which limits broke, what the lender should refund ($615.00 on the sample) and
drafts the letter. No account, and Verdict's server does not save your figures or forms.

Then ask the agent about your bill, or see the lender's side: the case is held until one person prepares a correction
and a different person approves it, with an audit record.

## How it uses the open agentic web

* The agent network, tools and links are plain public files and run in the visitor's browser on Cognizant's
  agentify-website runtime, unchanged, on a free model or the visitor's own key.
* Your bill is private context (`sly_data`). The model is told which limits broke and the amounts, not your fee names,
  forms or letter.
* The agent asks an insurer's and a title company's own sites what they need, only after you agree to each contact.
  Their sites can ask Verdict back. Both companies are simulated. To see it, open the agent page, choose the free chat
  and ask: "What is still missing on SYN-DEMO-0002, and what does the insurance company have to send?"
* Other sites' agents can call Verdict's read-only checks. None of them writes.

## How it is built

Python (FastAPI) holds the rules, arithmetic and audit chain. The site is plain HTML, CSS and JavaScript with a strict
content policy, Three.js for the films, on Google Cloud Run. The limits are in code, not in a prompt. Each amount the
agent writes is compared with the records it read; that check is also published as a small MIT library,
[`figure-check`](https://github.com/aaravjj2/Verdict/tree/main/packages/figure-check). Built with AI coding assistants, with tests and browser checks.

## Challenges

* Free models run out of daily allowance, so the page tries one and falls back to another. Some spare models invented
  totals and were rejected.
* In a test, a free model wrote $12.00 where the record says $120.00. The page flagged it. Models now get each amount
  in dollars, so they need not convert cents.
* A model told a buyer they owed the money the lender owed them. The tool result now says who pays, and
  the page warns when an answer plainly gets it the wrong way round.
* A model read two correct amounts and said both were owed to the buyer. One was a mistake in a disclosed figure, not a
  debt, and our check passed it because both numbers were in the record. The agent's rules now say which one is money
  owed, and the page warns about the wordings we know. Checking numbers is not the same as checking meaning.
* Keeping the figures you type out of model requests while still letting an agent talk about your bill.

## What we learned

Let code decide and agents explain, and ask before anything leaves the site.

## What is not done

* Partner companies are simulated; no independent site's agent is connected.
* The rules cover federal fee limits only and no lawyer has reviewed them. Loans are synthetic.
* Tried with three real AI models, but not through hosted Otari.
* Tested in Chromium, Firefox (without the 3D introduction) and WebKit, not Apple's Safari.

## What is next

A reviewed rule set, connections to lenders' systems, and real insurers and title companies publishing their own agents.

## Built with

python, fastapi, javascript, three.js, sqlite, postgresql, docker, google-cloud-run, neuro-san, agentify-website

## What was built during the submission period

All of Verdict. No part of it existed before 11 November 2026; its repository was created on 2 December 2026.
The agent runtime is Cognizant's.

## Picture captions

1. The buyer's front page.
2. A sample bill: $615.00 to be refunded, and why.
3. The letter to the lender.
4. Verdict asks before it contacts another company's site.
5. Read-only checks with live answers.
6. A second person decides; no agent can.
