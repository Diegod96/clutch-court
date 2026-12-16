# Nightly bake health

Open the **Nightly Bake** run in GitHub Actions and read its **Summary**. The stage table shows Bake, Build, Verify dist, and Deploy. A failed stage still fails the workflow. If Deploy did not succeed, the summary and a GitHub warning point to the interrupted stage or the setup logs.

After a successful deploy, the freshness check finds the latest date by the cutoff with a competitive game marked final in the `cdn.nba.com` NBA schedule. It checks that every final on that date appears in the active `index.json` with its scheduled game ID and date. The summary reports coverage for that slate. Competitive games include the regular season, playoffs, play-in, and NBA Cup final. Off-days and longer breaks leave the latest due slate unchanged. Exhibitions, scheduled games, live games, and finals still within the grace period are outside the check.

In **Settings → Secrets and variables → Actions → Variables**, set `CLUTCHCOURT_FRESHNESS_GRACE_DAYS` to a whole number from 0 to 365 to adjust the wait for SportsDataverse release assets. Dates use `America/New_York`. The default is one full calendar day after the game date. For example, a Friday run checks finals through Wednesday. With `0`, a Friday run checks through Thursday.

When `CLUTCHCOURT_SITE_URL` is set, the check fetches the public manifest and its revision-pinned index and compares the public revision with the verified deployment output. If the public revision does not match the verified deployment output, the freshness check retries the public fetch and warns if the mismatch persists. If the site URL is unset or the probe fails, the summary identifies `dist` as the source. Freshness warnings leave successful deploys green. An unavailable, empty, or invalid schedule reports coverage as unknown. A valid schedule with no eligible finals reports that no finals are due.

- For incomplete coverage, inspect the reported IDs, their pending or quarantined status, and any mismatched game dates. The warning lists up to five examples and reports the full missing count. Check the SportsDataverse release assets and bake logs before rerunning **Nightly Bake**.
- For a revision mismatch, verify the configured Cloudflare route and check whether it serves a cached manifest.
- GitHub schedules this workflow from the default branch. If a scheduled run never starts or the runner is terminated before it can write a summary, check the Actions run list and the default branch workflow.
