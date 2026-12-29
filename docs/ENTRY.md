# Entry text for the Open Agentic Web Challenge

Draft for the owner to paste into the entry form and edit. The form itself was not available when this was written, so
check its questions and length limits first. Every claim is about the product as it is.

**Name:** Verdict

**One line:** The final bill for a home changed. Verdict finds the difference to the cent, holds the file, and lets agents
explain it while people decide.

## The problem

Days before a home closing, a buyer gets the final bill. It can differ from the estimate they were promised. US rules
(12 CFR 1026.19(e)(3)) limit which closing costs may rise, and by how much, but a buyer has to know the rule, compare two
dense forms and do the sums. A general AI chat can read both forms and sound sure about a wrong number. Here, a wrong
number is money.

The mistake is real. The Consumer Financial Protection Bureau's
[Supervisory Highlights, Issue 16 (Summer 2017)](https://ConsumerFinance.gov/documents/5386/201709_cfpb_Supervisory-Highlights_Issue-16.pdf), pages 18 and 19, reports that its examiners found amounts paid at
closing above the Loan Estimate beyond the allowed tolerance, with corrective action that included repaying consumers.

## What it does

**For a home buyer.** Upload the two forms, or type the fees. Verdict shows which limits were broken, what should be
refunded, and drafts a letter to the lender. No account, and nothing is saved. A sample shows it in one click: a $495.00
fee that was never on the estimate and title fees $120.00 past their limit, so $615.00 is owed.

**Ask an agent about it.** The bill goes to the agent page as private context. The AI model is told which limits were
broken, by how much and what is owed, never the fee names or the figures typed.

**For a lender.** The same case is held until a closing specialist prepares a correction and a different person approves
it. The insurer and the title company are asked only for what is missing. Every step goes into an audit record that
shows if anyone changes it.

## Against the judging criteria

**Use of the open agentic web**

* The agent network, its tools and its links are published as plain files, and run in the visitor's browser on the
  runtime from Cognizant's agentify-website skill (commit b33d11b), unchanged by this project, on free models or the visitor's own key.
* The private bill uses the runtime's `sly_data`: the figures reach the bill tool without entering any model request.
* Verdict's agent asks the insurer's and title company's own sites what they need, after the visitor agrees to each
  contact, and their sites can ask Verdict. Both companies are simulated and built by this project.
* Any agent site can call the six case lookups and the bill check. None of them writes.
* Cognizant's checker passes its Stage 1 criteria on all three live sites (28 December 2026), with its real-model
  request skipped.

**Design**

One path from the question to the answer: the front page, two ways in, the amount and the letter, then the agent or the
lender's side. A 9-second film opens the site and a 90-second 3D film tells the story of one fee.

**Potential impact**

Anyone buying a home in the United States with a mortgage gets these two forms. The check covers the federal fee limits
only, and says so. The rules used have not been reviewed by a lawyer.

**Quality of the idea**

The server does the arithmetic and the agent explains it. The limits are in code, not in a prompt: the public agent has
only read tools, no agent can approve anything, and each amount the agent writes is compared with the records it read.

## Shared with others

[`packages/figure-check`](../packages/figure-check/) is that last check as a small library with no dependencies, under the
MIT licence: it records the amounts in your tool results and reports those in an AI's answer that are in none of them.

## How it is built

A Python (FastAPI) server holds the rules, the arithmetic and the audit chain. The site is plain HTML, CSS and JavaScript
with a strict content policy, and Three.js for the film. The full Python test suite passes on SQLite and PostgreSQL.

## What is not done

- A real AI model has only been tried through a free service, not with paid models.
- Tested in Chromium, Firefox (without the 3D introduction) and WebKit, not Apple's Safari.
- The partner companies are simulated. No independent site's agent is connected.
- The rules are a small fixture that no lawyer has reviewed. It is a demonstration, with synthetic loans.

More: [known limitations](../KNOWN-LIMITATIONS.md).

## What is next

A reviewed rule set, connections to the systems lenders already use, and real insurers and title companies publishing
agents of their own.

## What was built during the submission period

All of Verdict. No part of it existed before 11 November 2026, and the repository's history starts on 15 December 2026.
The agent runtime is Cognizant's, from the `agentify-website` skill.

## Before submitting

1. Fill in <https://verdict-closing-1096516352309.us-east4.run.app/agent/> as the site address, and the repository link. Give the `/agent/` address: Cognizant's page
   check passes there and fails on the bare address, which is the buyer's front page.
2. Upload [the video](VIDEO-SCRIPT.md) and `docs/images/`.
