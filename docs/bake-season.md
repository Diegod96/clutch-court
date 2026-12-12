# Choose a season for a live bake

`--season` takes the four-digit ending year used by SportsDataverse. The default is `2027` (2026–27), so scheduled bakes use the same source files as before. The selected year determines the play-by-play, lineups, possessions, and team game log filenames. The bake checks release asset digests before caching downloads and verifies the season on every play-by-play, lineup, and possession row before analysis.

To bake 2025–26 locally, run this from the repository root.

```sh
pnpm bake --live --season=2026 --out=tmp/bake-2026 --no-ai
```

Use an output directory outside `public/` for any season other than the default. Reuse a directory for subsequent bakes of the same season so the bake can check for regressions and retain the previous revision. Supply at most one external source for the same season with `--prev-origin`, `--prev-dir`, or `--prev-manifest`. With `--prev-manifest`, keep `revisions/` alongside the manifest at the supplied path or URL. A season mismatch aborts even when you supply `--allow-regressions`.

The bake rejects symlinks at the output root, `manifest.json`, and anywhere in `revisions/`. Revision directories must use the exact names recorded in the manifest. When the local and supplied manifests describe consecutive revisions, the newer history determines which revision to retain. When the active revisions match, the bake keeps the supplied rollback pointer if present and falls back to the local pointer otherwise. If the histories disagree and neither is a clear successor, use a separate output directory with the authoritative prior revision.

The regression gate checks games observed in both active revisions, even when one copy is incomplete. A restored revision must contain every game and team profile observed for that revision, with a baseline game count that matches its index. When an origin lacks baselines, the bake checks for profiles of teams named in the index before accepting it as legacy. An `--allow-regressions` game ID applies only to the newly baked slate. It never permits trimming a retained revision. The bake stops before publication if no available copy can preserve the known artifacts.

`--fixtures` uses the committed offline data and rejects `--season`. Use a separate output directory when alternating between fixture and live bakes.

## Recover an interrupted publication

Publication installs revisions before atomically updating `manifest.json`. A forced exit can leave an installed candidate, a `.staging-*` directory, or a displaced `revisions/<revision>.old-*` backup. The bake stops on these recovery artifacts so a retry cannot prune them.

1. Confirm the bake process has exited. Copy the entire output to a separate recovery location, including its manifest, revisions, staging, and backups.
2. Read `manifest.json` in the output to identify the committed current and previous revisions. Preserve both. If either directory is missing or incomplete, recover it from a verified backup or a complete copy from the same-season origin. Restore the exact revision name and move any incomplete copy aside. Leave staged manifests in the recovery copy.
3. Run `node scripts/verify-dist.mjs <output-directory>` and compare the retained revisions' `games/` files with `index.json` and `teams/` files with `baselines.json`. A legacy revision with no baselines has no team profiles. If there is no committed manifest or the retained revisions cannot be verified, use a fresh output with the authoritative same-season prior revision and keep the recovery copy.
4. Once the committed output is verified, move leftover staging and displaced backups outside the output, remove the empty `.bake-lock` directory if it remains, and retry.
