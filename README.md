# ClutchCourt

NBA shot-chart hexbin explorer, lineup on/off synergy tracker, and **4th-quarter clutch-collapse diagnostician** built with TypeScript, DuckDB, and vendor-agnostic AI.

## What It Does
- **Cloud-IP-Safe NBA Data Pipeline:** Pairs daily-updated **`hoopR-nba-data` Parquet** (`2026–27` season) with **`cdn.nba.com` live game JSON** (`x, y` shot coordinates, shot distance, assist attribution) — avoiding `stats.nba.com` cloud IP blocks entirely.
- **Deterministic Court & Clutch Analytics:** Renders half-court `d3-hexbin` shot maps (frequency + FG% vs. league average), Q1–Q3 vs. Final-5:00 clutch shot-diet shifts, and stint/lineup on-off swings via DuckDB window functions.
- **Film-Room Collapse Diagnostician (Vendor-Agnostic AI):** Queries DuckDB to diagnose blown 4th-quarter leads (rim/corner-3 → contested midrange shift, turnover spikes, assisted-FG% drops) and links every claim directly to clickable `actionNumber` possessions on the half-court map.

## Stack
- **Frontend:** Next.js / React + TypeScript, `d3-hexbin` SVG NBA half-court, clutch timeline
- **Data:** DuckDB / DuckDB-Wasm over `hoopR-nba-data` Parquet + `cdn.nba.com` JSON
- **AI:** Vercel AI SDK across ≥2 swappable LLM providers with play-ID verification

## Verified Free Public Data Sources (Dec 2026)
- **SportsDataverse `hoopR-nba-data`:** `https://github.com/sportsdataverse/hoopR-nba-data`
  - Live 2026–27 Parquet: `https://raw.githubusercontent.com/sportsdataverse/hoopR-nba-data/main/nba/pbp/parquet/play_by_play_2027.parquet`
- **NBA Live CDN JSON (no `stats.nba.com` blocks):**
  - Scoreboard: `https://cdn.nba.com/static/json/liveData/scoreboard/todaysScoreboard_00.json`
  - Play-by-Play: `https://cdn.nba.com/static/json/liveData/playbyplay/playbyplay_{gameId}.json`
  - Boxscore: `https://cdn.nba.com/static/json/liveData/boxscore/boxscore_{gameId}.json`

## Disclaimer
Non-commercial personal/portfolio sports analytics project.
