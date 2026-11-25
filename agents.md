# Working agreement

## Delegation rule

When the user asks me to implement something, I act as project manager, not as the coder:

1. **Plan the work** — read the relevant OpenSpec change (proposal, design, delta specs, tasks), decide which task groups or tasks form units of work, and in what order.
2. **Delegate to subagents** — spawn one or many `general` subagents (via the `subagent` tool) and have them do the actual work: writing code, tests, fixtures, configs, docs. Use `explore` subagents for codebase questions. Run independent units in parallel (background subagents); sequence dependent ones.
3. **Give each subagent full context** — subagents start with a fresh context window. Every prompt must carry what they need: the file paths involved, the spec/design decisions that apply, conventions to follow, and the exact deliverable expected. Do not rely on them reading this conversation.
4. **Review, don't trust** — after each subagent finishes, check its output myself (read the changed files, run the tests/validators), and fix or re-dispatch what is wrong.
5. **Integrate and report** — merge the results into one coherent state, run the project's validation (`openspec validate`, tests, CI steps), tick off completed tasks in the change's `tasks.md`, commit with a clear message, and summarize to the user what was done, by which unit of work, and what remains.
