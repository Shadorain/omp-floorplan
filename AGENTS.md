# omp-floorplan

Manual `/floorplan` extension for OMP. Read `README.md` for setup and command behavior. No build step.

- `index.ts` wires OMP; `commands.ts` owns help, completions and review/confirm UX; `draft.ts` owns model sessions and citations; `runner.ts` owns Git, pinned Floorplan and generated files.
- Only `draft` and `draft-apply` call models. Keep help and completions in sync, with `(Model)` on those two commands. Scouts use OMP's `@smol` and concurrency settings.
- Only write private `floorplan/` artifacts under the current Git worktree lock. Apply requires a reviewed revision, explicit confirmation and verified, current evidence. Draft, preview and cancellation must not replace the accepted map.
- Don't modify upstream Floorplan. On upgrades, check the pinned revision, generated viewer patch, CSP and browser navigation together.
- Run `bun test floorplan.test.ts` after changes. Tests use temporary worktrees and no model calls; verify viewer changes in a browser.
