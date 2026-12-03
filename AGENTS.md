# AGENTS.md — clutch-court

## Core Rules
1. **Never Depend on `stats.nba.com`:** `stats.nba.com` aggressively blocks cloud datacenter IPs. Use `sportsdataverse/hoopR-nba-data` Parquet and `cdn.nba.com` live JSON exclusively.
2. **Deterministic Basketball Math:** Shot-zone FG%, league-average deltas, clutch splits (final 5:00, margin <= 5), and lineup stint on/off swings are computed deterministically in DuckDB/TypeScript — never calculated in LLM prose. Every AI diagnostic bullet must reference verified `actionNumber` / play IDs.
3. **Vendor-Agnostic AI:** Support ≥2 swappable LLM providers via config and keep unit tests 100% offline against committed fixture games.
4. **Secrets & Hygiene:** Never commit `.env`, API keys, large downloaded Parquet dumps (`data/raw/`), or agent scratch (`.claude/`, `tmp/`).

## Gitflow & Delivery
- **Branches:** `main` holds released snapshots; `develop` is the ongoing integration branch.
- **Feature work:** Cut `feature/<short-name>` from `origin/develop`, open a PR targeting `develop`, verify (`pnpm typecheck && pnpm test`), and merge.
