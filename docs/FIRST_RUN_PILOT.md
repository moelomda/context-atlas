# First-run pilot

**Question.** Can a new developer use the handoff demo without coaching and explain what they would check next?

This is a protocol for five independent volunteers. No sessions are reported here. Run only with consent. Use a fresh checkout of one recorded public commit per person. Do not use a personal project, account credentials or private data.

## Session

1. Show only the README opening to the participant. Ask “What problem do you expect this to solve?” Record whether they can explain the purpose before seeing the steps. Do this for at least two people.
2. Start the clock when they open the instructions. Ask “Try the demo, then tell me what changed, what you would rely on and where you would look next.” Give no hints. Record the first obstacle, including missing prerequisites, and stop at ten minutes or on request.
3. Count a successful run only if `npm run demo` exits successfully. Count a useful result only if they also explain why the old review still needs checking after sync and identify both the implementation and test from the output. Record time to that explanation, including setup.
4. Ask whether anything was confusing. If they opt in, ask once after seven days whether they independently used Atlas on another task. A repeat of the demo does not count. Record missing responses as unknown.

## Record privately

Use one row per attempt, including failures. Keep only a random session code, public revision, OS, shell, Git, Node and npm versions, prior familiarity, time to run, time to useful result, first obstacle category, comprehension, and optional return or referral source. No names, paths, raw logs, screenshots, code, chats or Atlas state. Share only aggregate counts with consent.

## Decision

Aim for four successful runs and three useful results under ten minutes out of five attempts. If setup is the bottleneck, fix it first. If the run succeeds but the explanation fails, revise the demo and repeat with new participants. Look for at least one independent return on a different task before expanding the trial. A source demo cannot establish release installation, general coding quality or retention.
