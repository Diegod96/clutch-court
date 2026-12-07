# ClutchCourt

NBA **4th-quarter collapse diagnostician**: a static film room that shows how a team blew a Q4 lead, built with TypeScript, DuckDB, and vendor-agnostic AI.

## What It Does
- **Cloud-IP-Safe NBA Data Pipeline:** A nightly bake reads the **SportsDataverse `hoopR-nba-stats-data`** Parquet releases (2026–27 season, native NBA game and player IDs) and never calls `stats.nba.com`, which blocks cloud datacenter IPs.
- **Deterministic Collapse & Clutch Analytics:** DuckDB SQL and TypeScript compute the collapse window (eventual loser's Q4 peak lead of 8+ through the final event), Q4 vs. OT clutch splits, shot-zone shares and FG% (rim, non-rim paint, midrange, corner 3, above-the-break 3), turnover and assist rates, and verified lineup-stint on/off swings.
- **Collapse Film Room (Vendor-Agnostic AI):** A LangGraph diagnostician picks findings and example plays from a precomputed dossier (rim-share drop, midrange surge, 3PT cold spell, turnover spike, assist-rate drop, lineup-stint swing). Every claim uses server-owned wording filled with deterministic numbers and links to verified `actionNumber` plays on the half-court and margin timeline.
- **Season Shot Explorer (`/shots`, Slice 2):** League, team, or player hexbin shot charts (1.5 ft hexes) for the full season, 4th quarter, or clutch, colored by ΔPPS or ΔeFG% vs. league expectation for the same shot mix. Deltas are shrunk toward the league with Empirical Bayes (`k = 15` pseudo-attempts), and the bake writes `baselines.json` plus one `teams/<TRICODE>.json` per team in each revision; traded players merge their team files. Team views link back to that team's Film Room games.

## Stack (Slice 1)
- **Language & validation:** Plain TypeScript (strict) + Zod v4 contracts shared by the bake and the web app
- **Data (batch only):** `@duckdb/node-api` nightly bake over Parquet, emitting revisioned static JSON
- **AI (batch only):** LangGraph 1.7 three-node verify/repair graph across ≥2 swappable providers (Anthropic, OpenAI), with a deterministic fallback
- **Frontend:** React 19 + Vite 8 + TanStack Router + Tailwind CSS v4 static SPA
- **Hosting:** Cloudflare Workers Static Assets (assets-only, no Worker script)

## Data Sources (Dec 2026)
- **SportsDataverse `hoopR-nba-stats-data`** releases on [`sportsdataverse/sportsdataverse-data`](https://github.com/sportsdataverse/sportsdataverse-data/releases):
  - [`nba_stats_pbp`](https://github.com/sportsdataverse/sportsdataverse-data/releases/tag/nba_stats_pbp): `nba_play_by_play_2027.parquet`
  - [`nba_stats_game_lineups`](https://github.com/sportsdataverse/sportsdataverse-data/releases/tag/nba_stats_game_lineups): `nba_lineups_2027.parquet`
  - [`nba_stats_possessions`](https://github.com/sportsdataverse/sportsdataverse-data/releases/tag/nba_stats_possessions): `nba_possessions_2027.parquet`
- **NBA Live CDN JSON** (no `stats.nba.com` blocks):
  - Scoreboard: `https://cdn.nba.com/static/json/liveData/scoreboard/todaysScoreboard_00.json`
  - Play-by-Play: `https://cdn.nba.com/static/json/liveData/playbyplay/playbyplay_{gameId}.json`
  - Boxscore: `https://cdn.nba.com/static/json/liveData/boxscore/boxscore_{gameId}.json`

## Development
Requires Node 24 (`.nvmrc`; `>=22.12.0` works) and pnpm.

```sh
pnpm install
pnpm typecheck && pnpm test   # offline, no API keys needed
pnpm build                    # static SPA -> dist/
```

Copy `.env.example` to `.env` for the live bake and Cloudflare deploy.

## Attribution
Data: SportsDataverse hoopR-nba-stats-data, CC BY 4.0 ([license](https://creativecommons.org/licenses/by/4.0/)).

## Disclaimer
Non-commercial personal/portfolio sports analytics project. Not affiliated with the NBA.
