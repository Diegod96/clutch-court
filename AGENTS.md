# AGENTS.md — clutch-court

## Core Rules
1. **Never Depend on `stats.nba.com`:** `stats.nba.com` aggressively blocks cloud datacenter IPs, so never call it directly. Approved sources are the `sportsdataverse/hoopR-nba-stats-data` Parquet releases hosted on `sportsdataverse/sportsdataverse-data` (release tags `nba_stats_pbp`, `nba_stats_game_lineups`, `nba_stats_possessions`; CC BY 4.0, attribution required in `README.md` and the app footer) and `cdn.nba.com` live JSON.
2. **Deterministic Basketball Math:** Shot-zone FG%, league-average deltas, clutch splits (final 5:00, margin <= 5), and lineup stint on/off swings are computed deterministically in DuckDB/TypeScript — never calculated in LLM prose. Every AI diagnostic bullet must reference verified `actionNumber` / play IDs.
3. **Vendor-Agnostic AI:** Support ≥2 swappable LLM providers via config and keep unit tests 100% offline against committed fixture games.
4. **Secrets & Hygiene:** Never commit `.env`, API keys, large downloaded Parquet dumps (`data/raw/`), or agent scratch (`.claude/`, `tmp/`).

## Gitflow & Delivery
- **Branches:** `main` holds released snapshots; `develop` is the ongoing integration branch.
- **Feature work:** Cut `feature/<short-name>` from `origin/develop`, open a PR targeting `develop`, verify (`pnpm typecheck && pnpm test`), and merge.
