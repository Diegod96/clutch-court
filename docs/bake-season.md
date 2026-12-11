# Choose a season for a live bake

`--season` takes the four-digit ending year used by SportsDataverse. The default is `2027` (2026–27), so scheduled bakes use the same source files as before. The selected year determines the play-by-play, lineups, possessions, and team game log filenames. The bake checks release asset digests before caching downloads and verifies the season on every play-by-play, lineup, and possession row before analysis.

To bake 2025–26 locally, run this from the repository root.

```sh
pnpm bake --live --season=2026 --out=tmp/bake-2026 --no-ai
```

Use an output directory outside `public/` for any season other than the default. Reuse a directory for subsequent bakes of the same season so the bake can check for regressions and retain the previous revision. If you supply `--prev-origin`, `--prev-manifest`, or `--prev-dir`, use a previous bake for the same season. A season mismatch aborts even when you supply `--allow-regressions`.

The bake rejects symlinks at the output root, `manifest.json`, and anywhere in `revisions/`. When the local and supplied manifests describe consecutive revisions, the newer revision supplies the regression checks and rollback history. A deliberate rollback that drops published games requires explicit `--allow-regressions` game IDs. If the histories disagree and neither is a clear successor, use a separate output directory with the authoritative prior revision.

Publication preserves intact revision directories and uses a temporary `.bake-lock` directory inside the output. If a bake is forcibly stopped during publication, confirm that the process has exited before removing the empty lock directory and retrying.

`--fixtures` uses the committed offline data and rejects `--season`. Use a separate output directory when alternating between fixture and live bakes.
