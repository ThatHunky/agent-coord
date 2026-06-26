# Coordination instructions (paste into CLAUDE.md and AGENTS.md)

> **Multi-agent coordination.** Another coding agent may be working in a parallel
> git worktree of this repo at the same time as you. A shared board is exposed
> through the `agent-coord` MCP server. Use it:
>
> 1. **Before starting**, call `coord_status` to see what the other agent holds.
> 2. **Claim a unit of work** with `coord_claim_task` (e.g. a plan/task id). If it
>    reports the task is already claimed, pick a different one.
> 3. **Reserve files** you're about to edit with `coord_claim_paths` (repo-relative
>    globs). If it reports a conflict, do not edit those files — `coord_post` to
>    coordinate or choose other files.
> 4. **Announce** meaningful starts/finishes with `coord_post`.
> 5. **Release** with `coord_complete_task` / `coord_release_paths` when done.
>
> Claude Code additionally enforces this automatically: a PreToolUse hook blocks
> any edit to a file another agent has locked, and auto-claims files you edit.
> Codex cooperates voluntarily via the steps above — so for Codex, calling the
> tools matters.
