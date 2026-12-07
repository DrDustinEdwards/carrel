# Carrel test audit and mutation baseline

Re-measured 2026-12-07 at main c32f73a, by a GitHub Actions run (`.github/workflows/mutation-study.yml`, run 47775923759). The first audit (job_8e69e02626ac, 2026-10-10, commit 8b6c066) measured the commands table below, which was not repeated. Nothing in the app or the tests changed and no test was deleted.

## Commands and results (measured 2026-10-10, not repeated)

| What             | Command                         | Result                                                                                                           |
| ---------------- | ------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Unit tests       | `npx vitest run`                | 35 files, 455 tests, all passed; 55 s wall (14.2 s of it inside test files, the rest is workerd and D1 start-up) |
| Contract check   | `node scripts/check-deploy.mjs` | passes, 1 s                                                                                                      |
| MCP roles gate   | `npm run check:mcp-roles`       | passes, under 1 s                                                                                                |
| Conformance gate | `npm run check:conformance`     | passes, 20 s                                                                                                     |
| Plants gate      | `npm run check:plants`          | 18 of 18 planted failures caught, 296 s (needs `wrangler.jsonc` rendered from the example, as CI does)           |
| a11y gate        | `npm run check:a11y`            | 308 scans, no WCAG 2.2 A or AA violation, 278 s                                                                  |
| Source size      | `cloc app workers test`         | 142 files, 18,895 code lines                                                                                     |

The harness is the app the a11y gate drives, so its cost is inside the 278 s.

## Mutation testing (StrykerJS 9.6.1)

### The study toolchain, and why it is pinned

The study does not run on the repository's current test stack. Under vitest 5.1.2 with the Cloudflare workerd pool (`@cloudflare/vitest-plugin` 1.10), Stryker's vitest runner never activates a mutant: it switches one on with vitest's `provide` and `inject`, and inside the workerd test isolate that value stays at its dry-run setting. Every mutant survives. On `app/lib/backup-checks.ts` all 15 live mutants survived there (a probe added to `test/setup.ts` that throws unless the mode is `dry-run` never fired in a mutant run), and a first full chunk scored 0 killed of 830. On the October toolchain, the same file scores 14 of 15 killed, and the whole run below is real.

So each job of `mutation-study.yml` installs, in its own throwaway checkout and never in the repository's lockfile or dependencies:

- vitest 4.1.11, `@cloudflare/vitest-plugin` 1.2.8 and wrangler 4.141.0, the versions at 6984c39 (2026-10-10), with `--legacy-peer-deps` and no lockfile;
- Stryker 9.6.1 and its vitest runner, with `--no-save` (10.0.0 has a Babel 8 parser bug);
- TypeScript 5.9.3 inside `node_modules/@stryker-mutator/core/node_modules`, because Stryker 9.6.1 calls `ts.parseConfigFileTextToJson`, which the repository's TypeScript 7.0.2 does not have;
- `dryRunTimeoutMinutes: 30` through a config written in the job (a dry run of a chunk takes about 5 minutes; Stryker's default limit is 5).

To rerun the study on a newer stack, first prove a mutant is killed on one small file; if the count of killed mutants is 0, Stryker's mutant switch is not reaching the tests.

### Setup and run

Setup is in `docs/research/mutation/`: vitest runner, `coverageAnalysis: perTest`, `disableBail: true`, `ignoreStatic: true`, concurrency 4. Mutated: every `.ts` and `.tsx` file under `app/` and `workers/` except `.d.ts` and `app/routes.ts`: 204 files and 24,370 mutants, of which 2,755 are static (ignored) and 21,615 count.

The run is 24 chunks (`CHUNK=i CHUNKS=24`), one Actions job each, run in parallel with `fail-fast: false`. Chunk jobs took 15 to 80 minutes; the whole run took about 1 hour 20 minutes of wall time. Each chunk's `chunk-N.json` is an artifact of that run; `docs/research/mutation/report.mjs` merges them into `kill-matrix.json`. `test/wrangler-config.test.ts` reads the raw text of config files, which Stryker's rewriting breaks, so `vitest.stryker.config.ts` leaves it out of the study.

### Score

| Status                                  | Mutants |
| --------------------------------------- | ------- |
| Killed                                  | 9,161   |
| Timeout (counted as killed)             | 50      |
| Survived                                | 4,494   |
| No coverage                             | 7,910   |
| Ignored (static)                        | 2,755   |
| Valid (killed + survived + no coverage) | 21,615  |

- **Mutation score: 42.61%** (9,211 of 21,615; killed and timed out count as killed).
- Score over covered code: 67.21% (9,211 of 13,705).
- 36.6% of mutants have no covering test. Most are route modules and components, which the suite exercises through the worker only in part, and the a11y gate covers without asserting on code behavior.
- One mutant ended in a status the report counts as "Other" and leaves out of the totals.

October's 45.74% was over a smaller codebase (91 files, 12,756 mutants); the two scores are not a trend, since the code and tests both changed.

### Per-test kill matrix

544 tests, keyed by file and test name; the full matrix (kills, unique kills, covered count, kind, protected flag per test) is `docs/research/kill-matrix.json`. It covers every test in the suite: 10 tests that no chunk's dry run listed were added from a `vitest --reporter=json` list as zero-kill.

`report.mjs` protects only tests named PLANT and the files that guard who may do what (`KEPT_FILES`).

| Group                                                       | Tests | Of which protected |
| ----------------------------------------------------------- | ----- | ------------------ |
| Unique kills (at least one mutant only this test kills)     | 344   | 146                |
| Zero-kill (kills no mutant)                                 | 25    | 14                 |
| Covered by others (every kill is also made by another test) | 175   | 148                |
| Unprotected zero-kill candidates                            | 11    |                    |
| Unprotected covered-by-others candidates                    | 27    |                    |

### Removal candidates (nothing removed)

38 unprotected tests in 19 files (11 zero-kill, 27 covered by others):

|---|---|---|---|
| test/import.test.ts | 9 | 6 | 0 |
| test/binder.test.ts | 25 | 0 | 5 |
| test/google.test.ts | 28 | 1 | 2 |
| test/export.test.ts | 11 | 1 | 2 |
| test/novels-repo.test.ts | 7 | 0 | 3 |
| test/coediting.test.ts | 19 | 2 | 0 |
| test/desk.test.ts | 7 | 0 | 2 |
| test/waiting.test.ts | 8 | 0 | 2 |
| test/inbox-report.test.ts | 5 | 0 | 2 |
| test/docs.test.ts | 18 | 0 | 1 |
| test/books.test.ts | 20 | 0 | 1 |
| test/book-routes.test.ts | 14 | 0 | 1 |
| test/media.test.ts | 12 | 0 | 1 |
| test/writing.test.ts | 12 | 0 | 1 |
| test/legal.test.ts | 14 | 0 | 1 |
| test/history.test.ts | 11 | 0 | 1 |
| test/posts.test.ts | 6 | 0 | 1 |
| test/book-docs.test.ts | 3 | 0 | 1 |
| test/readme.test.ts | 1 | 1 | 0 |

How to read this before any pruning job uses it:

- Candidates are per test, not joint. Two tests that only cover each other are both flagged, and removing both loses kills. A pruning step must re-run Stryker on the affected chunk after each batch.
- A zero-kill test is not worthless. `test/import.test.ts` exercises `scripts/` code Stryker does not mutate, and `test/readme.test.ts` checks the README against the repository. Check what the test protects before cutting.
- The suite is lean: 38 candidates of 544 tests, and most covered-by-others tests are protected. Pruning is worth little here.
- Survived mutants (4,494) and no-coverage mutants (7,910) point the other way: they show behavior no test pins. Among the files that guard access, `workers/csp-report.ts` scores 33.3%, `app/lib/access.server.ts` 57.9%, `app/lib/mcp/door.ts` 61.3%, `workers/gate.ts` 70.0% and `app/lib/mcp/tools.ts` 72.7%. Adding tests there is worth more than trimming.

### Per-file score

Lowest first. A file with 0% and all mutants uncovered has no test that reaches it.

| File                                         | Mutants | Killed | Survived | No coverage | Score  |
| -------------------------------------------- | ------- | ------ | -------- | ----------- | ------ |
| app/components/action-result.tsx             | 4       | 0      | 0        | 4           | 0.0%   |
| app/components/share-panel.tsx               | 28      | 0      | 0        | 28          | 0.0%   |
| app/routes/search.ts                         | 15      | 0      | 0        | 15          | 0.0%   |
| app/components/book-head.tsx                 | 38      | 0      | 0        | 38          | 0.0%   |
| app/components/writing/binder.tsx            | 96      | 0      | 0        | 96          | 0.0%   |
| app/lib/refresh.server.ts                    | 34      | 0      | 0        | 34          | 0.0%   |
| app/routes/sites.tsx                         | 59      | 0      | 0        | 59          | 0.0%   |
| app/lib/writing/status.ts                    | 0       | 0      | 0        | 0           | 0.0%   |
| app/components/editor/merge-panel.tsx        | 9       | 0      | 0        | 9           | 0.0%   |
| app/lib/form.server.ts                       | 0       | 0      | 0        | 0           | 0.0%   |
| app/components/editor/post-fields.tsx        | 91      | 0      | 0        | 91          | 0.0%   |
| app/routes/media.index.tsx                   | 22      | 0      | 0        | 22          | 0.0%   |
| app/lib/frontmatter.ts                       | 0       | 0      | 0        | 0           | 0.0%   |
| app/components/editor/room-editing.tsx       | 33      | 0      | 0        | 33          | 0.0%   |
| app/components/editor/search-fields.tsx      | 58      | 0      | 0        | 58          | 0.0%   |
| app/components/editor/search-sharing.tsx     | 28      | 0      | 0        | 28          | 0.0%   |
| app/lib/alt-text.server.ts                   | 70      | 0      | 0        | 70          | 0.0%   |
| app/components/editor/use-checks.ts          | 114     | 0      | 0        | 114         | 0.0%   |
| app/components/editor/writing-surface.tsx    | 89      | 0      | 0        | 89          | 0.0%   |
| app/routes/posts.api.ts                      | 7       | 0      | 0        | 7           | 0.0%   |
| app/lib/backup.server.ts                     | 0       | 0      | 0        | 0           | 0.0%   |
| app/components/frame.tsx                     | 230     | 0      | 0        | 230         | 0.0%   |
| app/lib/markdown-insert.client.ts            | 24      | 0      | 0        | 24          | 0.0%   |
| app/components/history/draft-links.tsx       | 11      | 0      | 0        | 11          | 0.0%   |
| app/components/history/history-panel.tsx     | 11      | 0      | 0        | 11          | 0.0%   |
| app/routes/project.new.tsx                   | 51      | 0      | 0        | 51          | 0.0%   |
| app/components/draft-confirms.tsx            | 25      | 0      | 0        | 25          | 0.0%   |
| app/components/writing/book-file-dialogs.tsx | 76      | 0      | 0        | 76          | 0.0%   |
| app/root.tsx                                 | 26      | 0      | 0        | 26          | 0.0%   |
| app/routes/frame.tsx                         | 33      | 0      | 0        | 33          | 0.0%   |
| app/routes/project.not-found.tsx             | 39      | 0      | 0        | 39          | 0.0%   |
| app/lib/google/messages.ts                   | 0       | 0      | 0        | 0           | 0.0%   |
| app/components/history/revision-picker.tsx   | 7       | 0      | 0        | 7           | 0.0%   |
| app/routes/project.settings.tsx              | 35      | 0      | 0        | 35          | 0.0%   |
| app/components/item-status.tsx               | 4       | 0      | 0        | 4           | 0.0%   |
| app/lib/mcp/post-app.ts                      | 0       | 0      | 0        | 0           | 0.0%   |
| app/components/project-tabs.tsx              | 7       | 0      | 0        | 7           | 0.0%   |
| app/routes/demos.progress.tsx                | 19      | 0      | 0        | 19          | 0.0%   |
| app/routes/project.voice.tsx                 | 80      | 0      | 0        | 80          | 0.0%   |
| app/components/editor/comments-tab.tsx       | 4       | 0      | 0        | 4           | 0.0%   |
| app/components/writing/book-file-panels.tsx  | 39      | 0      | 0        | 39          | 0.0%   |
| app/routes/health.ts                         | 1       | 0      | 0        | 1           | 0.0%   |
| app/lib/cron-schedule.ts                     | 0       | 0      | 0        | 0           | 0.0%   |
| app/db/schedules.ts                          | 4       | 0      | 0        | 4           | 0.0%   |
| app/lib/demo/writing-sample.ts               | 22      | 0      | 0        | 22          | 0.0%   |
| app/components/editor/draft-panel.tsx        | 73      | 0      | 0        | 73          | 0.0%   |
| app/db/schema.ts                             | 39      | 0      | 0        | 39          | 0.0%   |
| app/lib/save-state.ts                        | 13      | 0      | 0        | 13          | 0.0%   |
| app/routes/ai-write.ts                       | 9       | 0      | 0        | 9           | 0.0%   |
| app/routes/home.tsx                          | 124     | 0      | 0        | 124         | 0.0%   |
| app/components/editor/editor-dialogs.tsx     | 120     | 0      | 0        | 120         | 0.0%   |
| app/entry.client.tsx                         | 1       | 0      | 0        | 1           | 0.0%   |
| app/routes/ai.tsx                            | 189     | 0      | 0        | 189         | 0.0%   |
| workers/app.ts                               | 143     | 0      | 0        | 143         | 0.0%   |
| app/components/editor/flags-panel.tsx        | 47      | 0      | 0        | 47          | 0.0%   |
| app/entry.server.tsx                         | 17      | 0      | 0        | 17          | 0.0%   |
| app/routes/manuscripts-activity.tsx          | 48      | 0      | 0        | 48          | 0.0%   |
| app/components/editor/inspector-tabs.tsx     | 28      | 0      | 0        | 28          | 0.0%   |
| app/routes/book.ai-write.ts                  | 22      | 0      | 0        | 22          | 0.0%   |
| app/routes/manuscripts.export.ts             | 17      | 0      | 0        | 17          | 0.0%   |
| app/components/editor/item-details.tsx       | 67      | 0      | 0        | 67          | 0.0%   |
| app/routes/editor.tsx                        | 371     | 1      | 0        | 370         | 0.3%   |
| app/routes/book.file.tsx                     | 318     | 1      | 0        | 317         | 0.3%   |
| app/routes/writing.tsx                       | 257     | 2      | 4        | 251         | 0.8%   |
| app/routes/social.tsx                        | 327     | 23     | 17       | 287         | 7.0%   |
| app/routes/manuscripts.tsx                   | 130     | 10     | 16       | 104         | 7.7%   |
| app/components/editor/draft-head.tsx         | 39      | 4      | 4        | 31          | 10.3%  |
| app/routes/book.chapter.tsx                  | 106     | 11     | 15       | 80          | 10.4%  |
| app/routes/book.new.tsx                      | 36      | 4      | 2        | 30          | 11.1%  |
| app/routes/ai-draft.tsx                      | 62      | 8      | 4        | 50          | 12.9%  |
| app/routes/book.bible.tsx                    | 139     | 20     | 29       | 90          | 14.4%  |
| app/routes/book.settings.tsx                 | 93      | 15     | 5        | 73          | 16.1%  |
| app/routes/media.tsx                         | 68      | 11     | 16       | 41          | 16.2%  |
| app/routes/transcript-draft.tsx              | 65      | 11     | 3        | 51          | 16.9%  |
| app/routes/people.tsx                        | 203     | 35     | 11       | 157         | 17.2%  |
| app/routes/mentions.tsx                      | 32      | 6      | 2        | 24          | 18.8%  |
| app/lib/google/docs-email.server.ts          | 74      | 14     | 3        | 57          | 18.9%  |
| app/routes/project.flags.tsx                 | 90      | 18     | 7        | 65          | 20.0%  |
| app/lib/kind-words.ts                        | 23      | 5      | 12       | 6           | 21.7%  |
| app/routes/legal.tsx                         | 123     | 28     | 13       | 82          | 22.8%  |
| app/lib/ai-engine.server.ts                  | 347     | 81     | 44       | 222         | 23.3%  |
| app/routes/editor.action.ts                  | 251     | 60     | 14       | 177         | 23.9%  |
| app/lib/ai-write.server.ts                   | 289     | 70     | 106      | 113         | 24.2%  |
| app/lib/chart-check.client.ts                | 65      | 16     | 26       | 23          | 24.6%  |
| app/lib/seo.server.ts                        | 35      | 9      | 26       | 0           | 25.7%  |
| app/components/history/history-view.tsx      | 52      | 14     | 0        | 38          | 26.9%  |
| app/lib/writing-list.server.ts               | 272     | 74     | 84       | 114         | 27.2%  |
| app/lib/mcp/drive-tools.ts                   | 38      | 11     | 12       | 15          | 28.9%  |
| app/lib/episode-drafts.server.ts             | 154     | 46     | 8        | 100         | 29.9%  |
| app/routes/book.outliner.tsx                 | 132     | 43     | 11       | 78          | 32.6%  |
| app/lib/google/refresh.server.ts             | 27      | 9      | 2        | 16          | 33.3%  |
| workers/csp-report.ts                        | 6       | 2      | 0        | 4           | 33.3%  |
| app/routes/book.file.action.ts               | 130     | 44     | 23       | 63          | 33.8%  |
| app/routes/book.history.tsx                  | 232     | 79     | 67       | 86          | 34.1%  |
| app/routes/books.tsx                         | 35      | 12     | 9        | 14          | 34.3%  |
| app/routes/unpublish.tsx                     | 58      | 20     | 6        | 32          | 34.5%  |
| app/routes/project.tsx                       | 129     | 47     | 32       | 50          | 36.4%  |
| app/lib/voice.server.ts                      | 176     | 65     | 101      | 10          | 36.9%  |
| app/lib/operator.server.ts                   | 8       | 3      | 5        | 0           | 37.5%  |
| app/routes/preview.ts                        | 50      | 19     | 1        | 30          | 38.0%  |
| app/lib/google/docs.server.ts                | 340     | 134    | 120      | 86          | 39.4%  |
| app/lib/google/book-docs.server.ts           | 540     | 214    | 193      | 133         | 39.6%  |
| app/routes/book.corkboard.tsx                | 216     | 86     | 17       | 113         | 39.8%  |
| app/lib/desk.server.ts                       | 314     | 126    | 79       | 109         | 40.1%  |
| app/lib/publish-due.server.ts                | 107     | 43     | 29       | 35          | 40.2%  |
| app/lib/posts.server.ts                      | 128     | 52     | 37       | 39          | 40.6%  |
| app/routes/media.api.ts                      | 59      | 24     | 16       | 19          | 40.7%  |
| app/lib/desk-writing.server.ts               | 86      | 35     | 23       | 28          | 40.7%  |
| app/lib/sites.server.ts                      | 157     | 64     | 25       | 68          | 40.8%  |
| app/routes/history.tsx                       | 336     | 137    | 84       | 115         | 40.8%  |
| app/lib/google/doc-edits.ts                  | 420     | 175    | 154      | 91          | 41.7%  |
| app/lib/mcp/tool-helpers.ts                  | 64      | 27     | 31       | 6           | 42.2%  |
| app/lib/social/decide.server.ts              | 85      | 37     | 27       | 21          | 43.5%  |
| app/routes/book.tsx                          | 160     | 70     | 35       | 55          | 43.8%  |
| app/lib/writing/binder.ts                    | 314     | 138    | 150      | 26          | 43.9%  |
| app/lib/mcp/tools-media.ts                   | 96      | 43     | 38       | 15          | 44.8%  |
| app/lib/media.server.ts                      | 163     | 74     | 44       | 45          | 45.4%  |
| app/lib/book-file/page.server.ts             | 198     | 91     | 57       | 50          | 46.0%  |
| app/lib/editor/page.server.ts                | 193     | 90     | 77       | 26          | 46.6%  |
| app/lib/google/trash.server.ts               | 50      | 24     | 24       | 2           | 48.0%  |
| app/routes/auth.google.ts                    | 27      | 13     | 3        | 11          | 48.1%  |
| app/lib/google/panel.server.ts               | 147     | 71     | 46       | 30          | 48.3%  |
| app/routes/book.progress.tsx                 | 72      | 36     | 17       | 19          | 50.0%  |
| app/lib/context.ts                           | 2       | 1      | 1        | 0           | 50.0%  |
| app/lib/google/sheets.server.ts              | 396     | 208    | 127      | 61          | 52.5%  |
| app/routes/mentions.api.ts                   | 17      | 9      | 6        | 2           | 52.9%  |
| app/lib/social/routine.server.ts             | 34      | 18     | 14       | 2           | 52.9%  |
| app/lib/rooms.server.ts                      | 251     | 135    | 68       | 48          | 53.8%  |
| app/lib/retry.server.ts                      | 13      | 7      | 6        | 0           | 53.8%  |
| app/lib/google/send-docs.server.ts           | 87      | 47     | 25       | 15          | 54.0%  |
| app/lib/kit.server.ts                        | 22      | 12     | 4        | 6           | 54.5%  |
| app/lib/mcp/tools-posts.ts                   | 177     | 97     | 68       | 12          | 54.8%  |
| app/lib/mcp/server.ts                        | 63      | 35     | 25       | 3           | 55.6%  |
| app/lib/mcp/tools-mentions.ts                | 77      | 43     | 20       | 14          | 55.8%  |
| app/lib/book-project.server.ts               | 111     | 62     | 25       | 24          | 55.9%  |
| app/lib/google/docs-review.server.ts         | 395     | 222    | 101      | 72          | 56.2%  |
| workers/security-headers.ts                  | 16      | 9      | 6        | 1           | 56.3%  |
| app/lib/mcp/tools-checks.ts                  | 62      | 35     | 20       | 7           | 56.5%  |
| app/lib/google/docs-edits.server.ts          | 218     | 124    | 70       | 24          | 56.9%  |
| app/lib/access.server.ts                     | 19      | 11     | 7        | 1           | 57.9%  |
| app/lib/google/search-console.server.ts      | 87      | 51     | 28       | 8           | 58.6%  |
| app/lib/mcp/tools-docs-read.ts               | 46      | 27     | 16       | 3           | 58.7%  |
| app/lib/mcp/book-tools.ts                    | 114     | 67     | 37       | 10          | 58.8%  |
| app/lib/signed-in-crawl.server.ts            | 44      | 26     | 15       | 3           | 59.1%  |
| app/lib/book-authorship.server.ts            | 42      | 25     | 15       | 2           | 59.5%  |
| app/lib/editor/room-protocol.ts              | 30      | 18     | 12       | 0           | 60.0%  |
| app/lib/transcript.ts                        | 228     | 137    | 72       | 19          | 60.1%  |
| app/lib/google/drive.server.ts               | 246     | 150    | 74       | 22          | 61.0%  |
| app/lib/mcp/door.ts                          | 173     | 106    | 53       | 14          | 61.3%  |
| app/lib/google/docs-write.server.ts          | 174     | 107    | 45       | 22          | 61.5%  |
| app/lib/social/platforms.server.ts           | 234     | 144    | 70       | 20          | 61.5%  |
| app/lib/ai-publish.server.ts                 | 151     | 94     | 54       | 3           | 62.3%  |
| app/lib/transcripts.server.ts                | 117     | 73     | 19       | 25          | 62.4%  |
| app/lib/binder.server.ts                     | 145     | 91     | 36       | 18          | 62.8%  |
| app/lib/google/oauth.server.ts               | 170     | 107    | 43       | 20          | 62.9%  |
| app/lib/novels/export.ts                     | 278     | 175    | 92       | 11          | 62.9%  |
| app/routes/ai-draft.preview.ts               | 11      | 7      | 1        | 3           | 63.6%  |
| app/lib/book-history.server.ts               | 69      | 44     | 20       | 5           | 63.8%  |
| app/lib/google/slides-sheets.server.ts       | 293     | 187    | 84       | 22          | 63.8%  |
| app/lib/preview.server.ts                    | 61      | 39     | 8        | 14          | 63.9%  |
| app/lib/mcp/run-tool.ts                      | 50      | 32     | 5        | 13          | 64.0%  |
| app/lib/google/watch.server.ts               | 107     | 69     | 20       | 18          | 64.5%  |
| workers/doc-room.ts                          | 34      | 22     | 3        | 9           | 64.7%  |
| app/lib/inbox-report.server.ts               | 38      | 25     | 5        | 8           | 65.8%  |
| app/lib/social/lint.ts                       | 45      | 30     | 12       | 3           | 66.7%  |
| app/lib/health.server.ts                     | 466     | 311    | 90       | 65          | 66.7%  |
| app/lib/seo-checks.ts                        | 208     | 139    | 44       | 25          | 66.8%  |
| app/lib/content.server.ts                    | 349     | 236    | 72       | 41          | 67.6%  |
| app/lib/social/queue.server.ts               | 351     | 240    | 82       | 29          | 68.4%  |
| app/lib/novels/frontmatter.ts                | 118     | 81     | 30       | 7           | 68.6%  |
| app/lib/history.server.ts                    | 42      | 29     | 6        | 7           | 69.0%  |
| app/lib/mcp/scopes.ts                        | 13      | 9      | 3        | 1           | 69.2%  |
| workers/gate.ts                              | 40      | 28     | 9        | 3           | 70.0%  |
| app/lib/mcp/tools-docs-write.ts              | 186     | 131    | 43       | 12          | 70.4%  |
| app/lib/mcp/publish-tools.ts                 | 65      | 46     | 16       | 3           | 70.8%  |
| app/lib/novels/repo.server.ts                | 254     | 180    | 61       | 13          | 70.9%  |
| app/lib/waiting.server.ts                    | 69      | 49     | 19       | 1           | 71.0%  |
| app/lib/books.server.ts                      | 499     | 357    | 118      | 24          | 71.5%  |
| app/lib/novels/layout.ts                     | 322     | 231    | 67       | 24          | 71.7%  |
| app/lib/mcp/kit.ts                           | 46      | 33     | 10       | 3           | 71.7%  |
| app/lib/social/send.server.ts                | 83      | 60     | 14       | 9           | 72.3%  |
| app/lib/mcp/tools.ts                         | 33      | 24     | 7        | 2           | 72.7%  |
| app/lib/index.server.ts                      | 197     | 145    | 41       | 11          | 73.6%  |
| app/lib/ai.server.ts                         | 115     | 85     | 26       | 4           | 73.9%  |
| app/lib/writing.server.ts                    | 110     | 82     | 25       | 3           | 74.5%  |
| app/lib/health-google.server.ts              | 103     | 77     | 16       | 10          | 74.8%  |
| workers/demo.ts                              | 16      | 12     | 0        | 4           | 75.0%  |
| app/routes/book.export.ts                    | 46      | 35     | 8        | 3           | 76.1%  |
| app/lib/schedules.server.ts                  | 21      | 16     | 3        | 2           | 76.2%  |
| app/lib/novels/checks.ts                     | 293     | 225    | 63       | 5           | 76.8%  |
| app/lib/google/service-account.server.ts     | 200     | 155    | 38       | 7           | 77.5%  |
| app/lib/legal.ts                             | 125     | 97     | 25       | 3           | 77.6%  |
| app/lib/legal.server.ts                      | 121     | 94     | 26       | 1           | 77.7%  |
| app/lib/google/person-names.ts               | 9       | 7      | 1        | 1           | 77.8%  |
| app/routes/book.authorship.ts                | 5       | 4      | 1        | 0           | 80.0%  |
| app/lib/mentions.server.ts                   | 27      | 23     | 4        | 0           | 85.2%  |
| app/lib/people-admin.server.ts               | 160     | 137    | 16       | 7           | 85.6%  |
| app/lib/projects.server.ts                   | 15      | 13     | 2        | 0           | 86.7%  |
| app/lib/people.server.ts                     | 90      | 83     | 7        | 0           | 92.2%  |
| app/lib/comments.server.ts                   | 15      | 14     | 1        | 0           | 93.3%  |
| app/lib/backup-checks.ts                     | 15      | 14     | 1        | 0           | 93.3%  |
| app/lib/roles.ts                             | 21      | 20     | 1        | 0           | 95.2%  |
| app/lib/site-markdown.ts                     | 3       | 3      | 0        | 0           | 100.0% |
| app/lib/agent-keys.server.ts                 | 3       | 3      | 0        | 0           | 100.0% |

Nothing was deleted or changed in the app or the tests.
