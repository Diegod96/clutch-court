# Nightly bake health

Open the **Nightly Bake** run in GitHub Actions and read its **Summary**. The stage table shows Bake, Build, Verify dist, and Deploy. A failed stage still fails the workflow. If Deploy did not succeed, the summary and a GitHub warning point to the interrupted stage or the setup logs.

After a successful deploy, the freshness check compares the latest game in the active `index.json` with the most recent completed regular season, playoff, play-in, or NBA Cup final due according to the `cdn.nba.com` NBA schedule. A refreshed manifest timestamp or revision cannot make old games current. An empty index counts as zero published games. Off-days and longer breaks leave the latest completed game unchanged, and scheduled or live games do not count.

In **Settings → Secrets and variables → Actions → Variables**, set `CLUTCHCOURT_FRESHNESS_GRACE_DAYS` to a whole number from 0 to 365 to adjust the wait for SportsDataverse release assets. Dates use `America/New_York`. The default is one full calendar day after the game date. For example, a Friday run checks finals through Wednesday. With `0`, a Friday run checks through Thursday.

When `CLUTCHCOURT_SITE_URL` is set, the check fetches the public manifest and its revision-pinned index and compares the public revision with the verified deployment output. If the site URL is unset or the probe fails, the summary identifies `dist` as the source. Freshness warnings leave successful deploys green. A schedule fetch or validation failure reports freshness as unknown.

- For stale games, check the SportsDataverse release assets and the pending and quarantined games in the bake logs before rerunning **Nightly Bake**.
- For a revision mismatch, verify the configured Cloudflare route and check whether it serves a cached manifest.
- GitHub schedules this workflow from the default branch. If a scheduled run never starts or the runner is terminated before it can write a summary, check the Actions run list and the default branch workflow.
