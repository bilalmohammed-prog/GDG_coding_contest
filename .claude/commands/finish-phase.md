---
description: Check a phase's exit criteria, record numbers, and prepare it for merge
argument-hint: <phase number>
---

Finish **Phase $ARGUMENTS** of the distributed-judge rewrite.

1. Read `CLAUDE.md` and this phase's section of `IMPLEMENTATION_PLAN.md`.
2. **Check every task checkbox.** For any that isn't ticked, check whether the work exists. List anything still missing, and stop if something required is missing.
3. **Run each exit criterion for real.** For each one, run the tests, `npm run verify`, the chaos script or the load test it calls for, and report pass or fail **with the actual output**. Don't mark a criterion as met without running it. If one can't be run, say why.
4. **Record numbers** in `docs/benchmarks.md` under this phase: throughput, p50/p95, error counts and whatever else the phase measures, compared with the previous phase and the Phase 0 baseline.
5. **Check the docs still match the code:**
   - `ARCHITECTURE.md` (and the diagram, if affected) reflects what was built.
   - `README.md` is updated if how to run the system changed.
   - List any differences, and fix the docs in this branch.
6. **Summarise for the PR:** what was built, the exit-criteria results, the numbers, and any decisions that changed and why.
7. **Ask before merging, tagging or pushing.** Suggest the tag `v0.<N>`.
