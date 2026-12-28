# Entry text for the Open Agentic Web Challenge

Draft for the owner to paste into the entry form and edit. The form itself was not available when this was written, so
check its questions and length limits first. Every claim is about the product as it is.

**Name:** Verdict

**One line:** The final bill for a home changed. Verdict finds the difference to the cent, holds the file, and lets agents
explain it while people decide.

## The problem

Three days before a home closing, a buyer gets the final bill. It can differ from the estimate they were promised, and the
rules say which fees may rise and by how much. Someone has to compare the two documents, work out what the lender owes, ask
the insurer and the title company for missing papers, and get a second person to sign off, all before closing day.

A general AI chat can read both documents and sound sure about a wrong number. In a closing, a wrong number is money.

## What it does

In the demonstration case, a $495.00 processing fee appears that was never on the estimate, and two title fees rise $120.00
past their limit. Verdict holds the file and shows a $615.00 credit owed to the buyer. A closing specialist prepares the
correction; a different person must approve it. Every step goes into an audit record that shows if anyone changes it.

Visitors can start without an account or a key:

- **A 90-second 3D film** tells the story of that one fee.
- **The public agent page** has a guided check that runs the agent's six tools on live data, and a button that asks the
  insurer's own site what it can send. Neither uses an AI model.
- **One click** enters the workspace as the specialist, the approver, the insurer or the administrator.

## How it uses the open agentic web

- **Published, readable agents.** The agent network, its tools and its links are plain files that other agents can read. It
  runs on Cognizant's own runtime, unmodified, in the visitor's browser, on free models or the visitor's own key.
- **Useful with your own paperwork.** Anyone, or any agent, can have the fees from their own Loan Estimate and Closing
  Disclosure checked against the federal limits: what is owed, why, the rule, and a letter. Nothing is stored.
- **Callable by any agent site.** Verdict shares its six reads, and no writes. The insurer's site uses them to ask which
  cases wait for it.
- **Agents that ask other companies' agents.** Verdict's agent can ask the insurer's site, which has its own agent
  and address, what it needs, and theirs can ask Verdict's. Both companies are simulated.
- **Consent every time.** The visitor sees the site and the question, and must agree to each contact.
  There is no "always allow".
- **Limits in code, not in a prompt.** The public agent has only read tools. Actions on a partner's site that write are
  removed before the model sees them. No agent can approve a correction.
- **Amounts checked after the model speaks.** The page compares each one with the server's records and warns about any it
  cannot find.

## How it is built

A Python (FastAPI) server holds the rules, the arithmetic and the audit chain. The site is plain HTML, CSS and JavaScript
with a strict content policy, and Three.js for the film. Each visitor to a hosted copy gets a separate workspace. The full
Python test suite passes on SQLite and PostgreSQL, and Cognizant's own site checker passes with its real-model request
skipped.

## What we learned

The hard part was not getting an agent to answer. It was deciding what an agent must never be able to do, and putting that
where no prompt can reach it. Testing the page the way a stranger would use it found more than reading the code.

## What is not done

- A real AI model has only been tried through a free service, not with paid models.
- Tested in Chromium, Firefox (without the 3D introduction) and WebKit, not Apple's Safari.
- The rules are a small fixture that no lawyer has reviewed. It is a demonstration, with synthetic loans.

More: [known limitations](../KNOWN-LIMITATIONS.md).

## What is next

A reviewed rule set, connections to the systems lenders already use, and real insurers and title companies publishing agents
of their own.

## Before submitting

1. Fill in <https://verdict-closing-1096516352309.us-east4.run.app> and the repository link.
2. Upload [the video](VIDEO-SCRIPT.md) and `docs/images/`.
