# ClutchCourt

ClutchCourt is an NBA 4th-quarter collapse film room, Empirical Bayes hexbin shot explorer, and same-night live game inspector. It is built with TypeScript, DuckDB, LangGraph, React 19, and Cloudflare Workers.

[![Live Demo](https://img.shields.io/badge/demo-live-0f766e)](https://clutch-court.clutch-court.workers.dev) [![CI](https://github.com/Diegod96/clutch-court/actions/workflows/ci.yml/badge.svg)](https://github.com/Diegod96/clutch-court/actions/workflows/ci.yml) [![Nightly Bake](https://github.com/Diegod96/clutch-court/actions/workflows/nightly-bake.yml/badge.svg)](https://github.com/Diegod96/clutch-court/actions/workflows/nightly-bake.yml) [![Data CC BY 4.0](https://img.shields.io/badge/data-CC%20BY%204.0-lightgrey)](https://creativecommons.org/licenses/by/4.0/)

New Orleans led Denver by 19 going into Q4 and lost 141-135 in overtime. [Watch the ClutchCourt walkthrough](https://clutch-court.clutch-court.workers.dev/demo), or open [cited play #551 in Film Room](https://clutch-court.clutch-court.workers.dev/game/0022600110?claim=rim_share_drop&play=551).

[![Film Room view with New Orleans's shot chart, deterministic findings, and play #551 highlighted](docs/media/film-room.png)](https://clutch-court.clutch-court.workers.dev/demo)

Live links: [Collapse Explorer](https://clutch-court.clutch-court.workers.dev/) | [Season Shot Explorer (`/shots`)](https://clutch-court.clutch-court.workers.dev/shots?split=clutch) | [Live Tonight (`/live`)](https://clutch-court.clutch-court.workers.dev/live)

## Architecture

```mermaid
flowchart LR
  subgraph Nightly["Nightly batch path"]
    SDV["SportsDataverse hoopR-nba-stats-data (Parquet)"]
    BAKE["GitHub Actions Nightly Bake (DuckDB SQL + LangGraph 3-node verify/repair)"]
    GATE["Release Gate (Zod v4 + dist/regression checks)"]
    STATIC["Cloudflare Workers Static Assets (revision-pinned JSON + lazy-split React 19 SPA)"]
    SDV --> BAKE --> GATE --> STATIC
  end

  subgraph Live["Same-night live path (zero stats.nba.com calls, zero runtime DB)"]
    CDN["NBA Live CDN (cdn.nba.com)"]
    PROXY["Cloudflare Worker /api/live/* (Referer header + edge cache)"]
    LIVEUI["Pure-TS provisional engine in /live"]
    CDN --> PROXY --> LIVEUI
  end
```

## Engineering decisions and trade-offs

| Problem | Choice | Why |
| --- | --- | --- |
| LLM math hallucinations | Compute every stat in DuckDB SQL and TypeScript, then run a 3-node LangGraph verify/repair loop (swappable Anthropic/OpenAI plus deterministic fallback) that selects structured finding IDs and verified `actionNumber` citations while server-owned templates fill in the numbers. | The model cannot invent boxscore numbers or miscalculate splits, and every bullet links directly to a real play on the court and margin timeline. |
| `stats.nba.com` cloud IP blocks and DB costs | Run a nightly GitHub Actions bake over SportsDataverse Parquet that writes immutable, revision-pinned static JSON (`manifest.json` with 1-prior-revision rollback retention) to Cloudflare Workers Static Assets. | Avoids `stats.nba.com` datacenter blocks, keeps runtime DB cost at $0, and prevents deploy-skew reads during rollouts. |
| Small-sample shot-chart noise | Bin shots into 1.5 ft pointy-top hexbins and apply Empirical Bayes shrinkage (`k = 15` pseudo-attempts) toward shot-mix-weighted league zone priors. | Stops 1-for-1 bins from dominating ΔPPS or ΔeFG% colors while preserving high-volume shooting patterns. |
| Same-night visibility without bad lineup math | Proxy `cdn.nba.com` through a small edge-cached Cloudflare Worker at `/api/live/*` and run a pure-TS shot-zone classifier (100% parity-tested against DuckDB SQL) for provisional margin, Q4/clutch splits, and closing-5 boxscores. | Gives same-night coverage without guessing stint on/off or official possessions, which wait for the overnight `hoopR` bake. |
| Fast, deterministic CI and small initial bundle | Run 499 Vitest unit tests and 47 Playwright E2E tests (including 390×844 mobile overflow checks) 100% offline against committed fixtures, and lazy-split `/game/$gameId`, `/shots`, and `/live`. | Keeps CI repeatable without external network flakiness or API keys, and holds the initial JS bundle around 430 kB. |

## Feature gallery

The walkthrough video, Collapse Explorer, Film Room, and Shot Explorer use a 329-game archive through Dec 5, 2026. The archived Live Tonight view uses a separately recorded game feed.

| Collapse Explorer | Film Room |
| --- | --- |
| ![Collapse Explorer listing 329 games and 20 collapses led by NOP 135 at DEN 141](docs/media/collapse-explorer.png) | ![Film Room showing New Orleans's shot chart beside deterministic findings with play #551 highlighted](docs/media/film-room.png) |
| 329 games and 20 collapses, led by NOP 135 at DEN 141. | New Orleans's shot chart beside deterministic findings, with play #551 highlighted. |

| Shot Explorer | Live Tonight (archived feed) |
| --- | --- |
| ![Shot Explorer with Denver's clutch hexbin court, one pinned hex, and five zones](docs/media/hexbin-explorer.png) | ![Archived Live Tonight view of NOP-DEN with Q4 split, margin chart, and zone breakdown](docs/media/live-tonight.png) |
| Denver's clutch hexbin court, one pinned hex, and five zones. | NOP-DEN with the Q4 split, margin chart, and zone breakdown. |

## Stack

- TypeScript (strict) and Zod v4 schemas shared between the bake pipeline and the web app
- DuckDB (`@duckdb/node-api`) for nightly Parquet aggregation
- LangGraph 1.7 for the 3-node verify/repair diagnostic loop (Anthropic, OpenAI, or deterministic fallback)
- React 19, Vite 8, TanStack Router, and Tailwind CSS v4
- Cloudflare Workers Static Assets and the `/api/live/*` proxy Worker
- Vitest and Playwright

## Local development

Requires Node 24 (see `.nvmrc`) and pnpm.

```sh
pnpm install
pnpm typecheck && pnpm test
pnpm build && pnpm test:e2e
pnpm dev
```

Copy `.env.example` to `.env` if you want to run the live nightly bake or deploy to Cloudflare. Offline tests and local fixture development need no API keys.

To capture local fixture media from a clean checkout after `pnpm build`, run `pnpm bake --fixtures --no-ai --out=dist` followed by `pnpm showcase:capture`. The local fixture sample has 4 games. Captures replace `docs/media/*.png` and `public/og-card.png`, and save `tmp/clutchcourt-demo.mp4` without changing the committed public MP4.

### Optional AI diagnoses

Film Room can show deterministic collapse findings with verified play citations when a game has no published AI diagnosis. When no finding meets its evidence threshold, Film Room shows **Insufficient Evidence**.

- To enable Anthropic or OpenAI in the nightly bake, set the corresponding GitHub Actions repository secret, `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`. Set both to enable both providers. A provider appears in Film Room when it has a result with findings for that game, and any deterministic fallback is labeled.
- For a local bake, export the same variables in the shell that runs `pnpm bake`. Use `CLUTCHCOURT_ANTHROPIC_MODEL` or `CLUTCHCOURT_OPENAI_MODEL` to override the default model for the corresponding provider.
- The nightly bake defaults to **50 provider calls total per run**, shared across providers. Initial requests and repair attempts each count toward the cap. Cache hits and games without findings use zero calls. Set `max_ai_calls` when dispatching the workflow or pass `--max-ai-calls=N` locally. A cap of zero allows cache reuse without new requests.
- Use the workflow's `no_ai` input or the CLI's `--no-ai` flag to skip provider calls and the diagnosis cache. Film Room still shows play-linked dossier findings wherever the bake found evidence.

**Migrating older local fixtures.** Scripted examples now use distinct model IDs. Earlier fixtures, including `2026-12-02-5fdec75a`, used real provider IDs. If you reused those fixtures in a local provider bake, start with a new `--ai-cache` file and a fresh `--out` directory. Omit any `--prev-*` inputs pointing to those fixtures, since they can repopulate the cache. Keep unrelated provider caches and live publication history intact.

## Data sources and attribution

- SportsDataverse `hoopR-nba-stats-data` Parquet releases on [`sportsdataverse/sportsdataverse-data`](https://github.com/sportsdataverse/sportsdataverse-data/releases) (`nba_stats_pbp`, `nba_stats_game_lineups`, `nba_stats_possessions`), licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- NBA Live CDN (`cdn.nba.com`) for same-night provisional live feeds. ClutchCourt never calls `stats.nba.com`.

## Disclaimer

Non-commercial personal/portfolio sports analytics project. Not affiliated with the NBA.
