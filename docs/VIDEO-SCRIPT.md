# Video script (2:18)

Recorded from the running product, with a text-to-speech voice; record your own over it if you prefer. Everything on screen is the running product with synthetic data.
Record each shot separately at 1920 × 1080 and cut them together. Speak at a normal pace: no line needs
more than 1.7 words a second.

## Before recording

1. Start Verdict. It starts the two simulated partner sites too. `--reset` starts the demo over, so the
   correction in shot 4 is waiting again:
   ```bash
   uv run python tools/serve.py --demo --reset
   ```
2. Open <http://127.0.0.1:8100/agent/>, select **Chat free, no key** (or enter your own key under
   **AI model settings**, and never show it in the recording). Try shot 3 once before you record it.

## Shots

| # | Time | On screen | Say |
| --- | --- | --- | --- |
| 1 | 0:00–0:20 | <http://127.0.0.1:8100/intro3d/>, recorded from “One line was never promised” to “So the file is held” (18 s to 38 s of the film) | “Days before a home closing, the final bill can quietly change. Here, a four hundred and ninety-five dollar fee appears that the buyer was never promised. Verdict finds it, and holds the file.” |
| 2 | 0:20–0:43 | <http://127.0.0.1:8100/agent/>, choose **SYN-DEMO-0003**, select **Run guided check**, scroll slowly through the answers and stop on the amounts | “This is our public agent page. These are the agent's own tools, reading live server data. The lender owes the buyer six hundred and fifteen dollars. The amounts come from exact arithmetic on the server, never from an AI model.” |
| 3 | 0:43–1:08 | Same page, **Closing desk**: ask “What would the insurance company need to send for a binder?” Show the consent card, allow it, show the answer | “Now I ask what the insurer needs to send. The agent wants to ask the insurer's own website, a different site with its own agent. It shows me the exact question and waits. I agree, and the answer comes back.” |
| 4 | 1:08–1:32 | <http://127.0.0.1:8100/signin.html>, enter as **Robin Approver**, select **Approve correction**, then **Approve**. Stop on the before and approved values | “No agent can approve anything. Casey prepared this correction, so Casey can't approve it either. Robin can. The credit goes from zero to six hundred and fifteen dollars, and the decision gets an audit receipt.” |
| 5 | 1:32–1:58 | <http://127.0.0.1:8100/check/>, select **Run example check** (or fill in the example and check it), scroll to the result and the letter | “This also works on your own closing. Type in what you were quoted and what you were charged. Verdict applies the federal limits, shows what is owed, here five hundred and forty-five dollars, and drafts a letter to your lender. Nothing is saved, and it is not legal advice.” |
| 6 | 1:58–2:18 | Back to <http://127.0.0.1:8100/agent/>, **SYN-DEMO-0003**, **Run guided check** again. End on “Readiness is REVIEW_READY” and the audit answer | “Back on the public page, the same case is ready for review, and its audit chain still verifies. Agents that explain. People who decide. A record anyone can check. This is Verdict.” |

## If the chat does not answer

Record this as shot 3 instead; it needs no AI model and takes the same 25 seconds. On the same page, under
**Ask another company**, select **Ask Harborline Insurance**, stop on the question, select **Allow once** and
show the answer. Say:

“Now I ask what the insurer can send. This opens the insurer's own website, a different site, so Verdict asks
me first. I agree, and the answer comes back. The insurer also shares an action that writes. This page leaves
it alone.”

Do not call that step an AI agent, and do not record the scripted test router as if it were an AI model.

## Do not say

- That Verdict is in production use, certified or legally approved. It is a public demonstration.
- That the partner companies are real. Harborline and Keystone are simulated.
- That Verdict releases closings or moves money. It never does.
