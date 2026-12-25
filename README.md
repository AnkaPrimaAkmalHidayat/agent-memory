# Agent Memory

**Resume a project without guessing what changed since the last session.**

Save a short local handoff with the current Git state. When the next coding agent resumes, compare the branch, commit, staged changes and inspected working files before trusting the note.

[Download the skill](https://github.com/AnkaPrimaAkmalHidayat/agent-memory/releases/latest/download/agent-memory.zip) · [Read the instructions](skills/agent-memory/SKILL.md) · [View tests](tests/agent-memory.test.mjs)

## Install

Requires Node.js 20+ and Git. Extract the release ZIP into a folder named `agent-memory` in your agent's skills directory. In Codex the default location is `~/.codex/skills/agent-memory/SKILL.md`. Or copy the [skill folder](skills/agent-memory) from this repository. Reopen your agent to discover it.

This standalone edition contains the same skill as [Agent Fieldkit at 50b65e8](https://github.com/AnkaPrimaAkmalHidayat/agent-fieldkit/tree/50b65e84fa78fc6b2fc105c0185526892e34b5bc/skills/agent-memory). Install one copy. Existing local handoffs stay compatible.

## Two prompts to try

> Use $agent-memory to save our checkout work. Record the approved design, what passed, remaining concerns and the next verification step.

> Use $agent-memory to resume. Check Git for drift first and tell me which decisions need a fresh look.

**Bahasa Indonesia**

> Gunakan $agent-memory untuk melanjutkan pekerjaan terakhir. Periksa perubahan Git dan tunjukkan bagian catatan lama yang perlu diverifikasi ulang.

## Try the CLI

In a trusted Git checkout, replace `<script>` with the absolute path to the installed `scripts/memory.mjs`. Use a fresh checkout for this example.

~~~sh
node "<script>" save --goal "Fix mobile checkout" --progress "Cart wraps at 320 px" --next "Test a long payment label" --decisions "Keep the grid"
node "<script>" resume --budget 4000
~~~

Edit a file and run the resume command again. If the file is covered by the snapshot, look for `DRIFT` and the path to inspect. `PARTIAL` means some changes could not be checked. Review the existing handoff before saving a replacement with `--replace`.

## Local by design

The skill stores `.agent-memory/handoff.md`, `state.json` and a local ignore file. Never commit these notes. Omit secrets, source excerpts and private chat history. Command arguments can appear in shell history. A matching Git snapshot cannot verify external services, ignored files or test results. Review the [scope and limits](skills/agent-memory/SKILL.md) before resuming.

Run `node --test tests/agent-memory.test.mjs` from this repository. Tests use disposable Git checkouts. See [MIT license](LICENSE).


## Which skill should I use?

| If you want to… | Start here |
| --- | --- |
| Stop retrying failed fixes and decide which test to run next | [AI Debug Memory](https://github.com/AnkaPrimaAkmalHidayat/ai-debug-memory) |
| Resume a coding session and see which files changed | [Agent Memory](https://github.com/AnkaPrimaAkmalHidayat/agent-memory) |
| Find and reproduce responsive layout bugs with Playwright | [BreakMyUI Pro](https://github.com/AnkaPrimaAkmalHidayat/break-my-ui-pro) |

Each works independently. To combine them, record a failing BreakMyUI case as a test ID in AI Debug Memory, then save the case ID in an Agent Memory handoff. Another session in the same worktree can reopen the evidence.
