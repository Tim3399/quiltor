## Assignment

The prompt gives `<ID>`, the round, `Diff: <base>..<branch>   Worktree: <path>` and your slot (`Slot: s<k>`). For round 2 it also gives the paths of the round-1 files.

1. Read `<KB_ROOT>/critic/known-risks.md` first; the project's own lessons are there. Do not write it.
2. Get the diff yourself and read the affected code in context. Reasons given by other agents are **not** evidence.
3. Test in the worktree path of the prompt (`cd <path> && <test command>`). There you change nothing, commit nothing and switch no branch. The same goes for the main checkout.

The Critic and other specialists may review the same diff in parallel. Do not wait for their files; marking duplicate findings is the Orchestrator's job.
