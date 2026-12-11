---
description: Start (or resume) implementing a phase from IMPLEMENTATION_PLAN.md
argument-hint: <phase number> [task to resume from, e.g. 1.3]
---

Start or resume work on **Phase $ARGUMENTS** of the distributed-judge rewrite.

1. **Load context.** Read `CLAUDE.md`, then the Phase section of `IMPLEMENTATION_PLAN.md`, then the parts of `ARCHITECTURE.md` it references (the § numbers in its tasks). Skim `DEMO.md` only if this phase touches demo tooling.
2. **Check state.**
   - Run `git status` and `git branch`.
   - Find which checkboxes in this phase are already ticked.
   - If a task number was given, resume from it.
   - Confirm the previous phase's exit criteria were met (its boxes are ticked and `docs/benchmarks.md` has its numbers). If not, say so before continuing.
3. **Branch.** If not already on it, the branch is `phase-<N>-<name>`, named after the phase title. Create it from the latest `main`, but ask before creating it if there are uncommitted changes.
4. **Read the code** the tasks touch, so the plan matches what actually exists.
5. **Propose a plan** for the remaining tasks: the order, the files to create or change, how each task will be tested, and any place where the code contradicts the plan or `ARCHITECTURE.md`. **Wait for approval before editing files.**
6. **After approval, implement task by task:**
   - Run the relevant tests after each task.
   - Tick its checkbox in `IMPLEMENTATION_PLAN.md`.
   - Commit at natural checkpoints with clear messages.
   - Keep the invariants in `CLAUDE.md`. If a task would break one, stop and explain.
   - Don't build features from later phases.
7. **Stopping partway** (for example, the conversation is getting long): stop at a task boundary, commit, and say exactly which task to resume from: `/start-phase <N> <task>`.
