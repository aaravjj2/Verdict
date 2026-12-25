# Video script (1:52)

For the owner to record and narrate. Everything on screen is the running product with synthetic data.
Record each shot separately at 1920 × 1080 and cut them together. Speak at a normal pace: no line needs
more than 1.7 words a second.

## Before recording

1. Start Verdict. It starts the two simulated partner sites too. `--reset` starts the demo over, so the
   correction in shot 4 is waiting again:
   ```bash
   uv run python tools/serve.py --demo --reset
   ```
2. Open <http://127.0.0.1:8100/agent/>, open **AI model settings** and enter your own provider key.
   Never show the settings or the key in the recording. Try shot 3 once before you record it: no real AI
   model has been run on this version yet.

## Shots

| # | Time | On screen | Say |
| --- | --- | --- | --- |
| 1 | 0:00–0:20 | <http://127.0.0.1:8100/intro3d/>, recorded from “One line was never promised” to “So the file is held” (18 s to 38 s of the film) | “Days before a home closing, the final bill can quietly change. Here, a four hundred and ninety-five dollar fee appears that the buyer was never promised. Verdict finds it, and holds the file.” |
| 2 | 0:20–0:43 | <http://127.0.0.1:8100/agent/>, choose **SYN-DEMO-0003**, select **Run guided check**, scroll slowly through the answers and stop on the amounts | “This is our public agent page. These are the agent's own tools, reading live server data. The lender owes the buyer six hundred and fifteen dollars. The amounts come from exact arithmetic on the server, never from an AI model.” |
| 3 | 0:43–1:08 | Same page, **Closing desk**: ask “What would the insurance company need to send for a binder?” Show the consent card, allow it, show the answer | “Now I ask what the insurer needs to send. The agent wants to ask the insurer's own website, a different site with its own agent. It shows me the exact question and waits. I agree, and the answer comes back.” |
| 4 | 1:08–1:32 | <http://127.0.0.1:8100/signin.html>, enter as **Robin Approver**, select **Approve correction**, then **Approve**. Stop on the before and approved values | “No agent can approve anything. Casey prepared this correction, so Casey can't approve it either. Robin can. The credit goes from zero to six hundred and fifteen dollars, and the decision gets an audit receipt.” |
| 5 | 1:32–1:52 | Back to <http://127.0.0.1:8100/agent/>, **SYN-DEMO-0003**, **Run guided check** again. End on “Readiness is REVIEW_READY” and the audit answer | “Back on the public page, the same case is ready for review, and its audit chain still verifies. Agents that explain. People who decide. A record anyone can check. This is Verdict.” |

## If there is no provider key

Record this as shot 3 instead; it needs no AI model and takes the same 25 seconds. On the same page, under
**Ask another company**, select **Ask Harborline Insurance**, stop on the question, select **Allow once** and
show the answer. Say:

“Now I ask what the insurer can send. This opens the insurer's own website, a different site, so Verdict asks
me first. I agree, and the answer comes back. The insurer also shares an action that writes. This page leaves
it alone.”

Do not call that step an AI agent, and do not record the scripted test router as if it were an AI model.

## Do not say

- That Verdict is deployed, in use, certified or legally approved. It is a demonstration.
- That the partner companies are real. Harborline and Keystone are simulated.
- That Verdict releases closings or moves money. It never does.
