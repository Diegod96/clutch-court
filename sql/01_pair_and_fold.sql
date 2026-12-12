-- 01_pair_and_fold.sql
-- Inputs : raw_pbp, raw_lineups, raw_possessions (each with filename + file_row_number).
-- Outputs: game_statuses, folded_plays (ok games only), game_meta (ok games only), roster (ok games only).
-- Status priority (lower wins): pending > PAIRING_NULL_KEY > PAIRING_NON_CONTIGUOUS > PAIRING_ROW_COUNT_MISMATCH
--   > PAIRING_MISMATCH > FOLD_ORPHAN_BLANK > LINEUP_SWAP_AMBIGUITY > FOLD_ORPHAN_SECONDARY > FOLD_AMBIGUOUS_PARENT
--   > FOLD_DUPLICATE_SECONDARY > FOLD_DUPLICATE_ACTION > CLOCK_OUT_OF_BOUNDS
--   > FREE_THROW_UNRESOLVED > POSSESSION_SCORE_MISMATCH.

-- ---------- 1. Game discovery (3-state: pending first) ----------

CREATE OR REPLACE TEMP TABLE all_games AS
SELECT DISTINCT game_id FROM (
  SELECT game_id FROM raw_pbp
  UNION ALL SELECT game_id FROM raw_lineups
  UNION ALL SELECT game_id FROM raw_possessions
) WHERE game_id IS NOT NULL;

CREATE OR REPLACE TEMP TABLE game_issues (game_id VARCHAR, priority INTEGER, code VARCHAR, detail VARCHAR);

INSERT INTO game_issues
SELECT g.game_id, 0, 'pending',
  'missing from: ' || concat_ws(', ',
    CASE WHEN NOT EXISTS (SELECT 1 FROM raw_pbp r WHERE r.game_id = g.game_id) THEN 'pbp' END,
    CASE WHEN NOT EXISTS (SELECT 1 FROM raw_lineups r WHERE r.game_id = g.game_id) THEN 'lineups' END,
    CASE WHEN NOT EXISTS (SELECT 1 FROM raw_possessions r WHERE r.game_id = g.game_id) THEN 'possessions' END)
FROM all_games g
WHERE NOT EXISTS (SELECT 1 FROM raw_pbp r WHERE r.game_id = g.game_id)
   OR NOT EXISTS (SELECT 1 FROM raw_lineups r WHERE r.game_id = g.game_id)
   OR NOT EXISTS (SELECT 1 FROM raw_possessions r WHERE r.game_id = g.game_id);

-- ---------- 2. Fail-closed pbp/lineups pairing ----------
-- A NULL game_id row is attributed to the game block it physically sits in (nearest non-null neighbour).

CREATE OR REPLACE TEMP TABLE pbp_ord AS
WITH g AS (
  SELECT *, ROW_NUMBER() OVER (ORDER BY filename, file_row_number) AS global_rn FROM raw_pbp
), e AS (
  SELECT *, COALESCE(game_id,
      LAST_VALUE(game_id IGNORE NULLS) OVER (PARTITION BY filename ORDER BY global_rn ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW),
      FIRST_VALUE(game_id IGNORE NULLS) OVER (PARTITION BY filename ORDER BY global_rn ROWS BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING)
    ) AS eff_game_id
  FROM g
)
SELECT *, ROW_NUMBER() OVER (PARTITION BY eff_game_id ORDER BY filename, file_row_number) AS game_row_ordinal FROM e;

CREATE OR REPLACE TEMP TABLE lineups_ord AS
WITH g AS (
  SELECT *, ROW_NUMBER() OVER (ORDER BY filename, file_row_number) AS global_rn FROM raw_lineups
), e AS (
  SELECT *, COALESCE(game_id,
      LAST_VALUE(game_id IGNORE NULLS) OVER (PARTITION BY filename ORDER BY global_rn ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW),
      FIRST_VALUE(game_id IGNORE NULLS) OVER (PARTITION BY filename ORDER BY global_rn ROWS BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING)
    ) AS eff_game_id
  FROM g
)
SELECT *, ROW_NUMBER() OVER (PARTITION BY eff_game_id ORDER BY filename, file_row_number) AS game_row_ordinal FROM e;

CREATE OR REPLACE TEMP TABLE candidate_games AS
SELECT game_id FROM all_games WHERE game_id NOT IN (SELECT game_id FROM game_issues);

INSERT INTO game_issues
SELECT eff_game_id, 1, 'PAIRING_NULL_KEY', 'rows with NULL game_id/action_number/period/season: ' || CAST(count(*) AS VARCHAR)
FROM (
  SELECT eff_game_id FROM pbp_ord
  WHERE game_id IS NULL OR action_number IS NULL OR period IS NULL OR season IS NULL
  UNION ALL
  SELECT eff_game_id FROM lineups_ord
  WHERE game_id IS NULL OR action_number IS NULL OR period IS NULL OR season IS NULL
)
WHERE eff_game_id IN (SELECT game_id FROM candidate_games)
GROUP BY eff_game_id;

INSERT INTO game_issues
SELECT eff_game_id, 2, 'PAIRING_NON_CONTIGUOUS', string_agg(src, ', ' ORDER BY src) || ' rows are not physically contiguous'
FROM (
  SELECT 'pbp' AS src, eff_game_id FROM pbp_ord GROUP BY eff_game_id
  HAVING max(global_rn) - min(global_rn) + 1 <> count(*)
  UNION ALL
  SELECT 'lineups' AS src, eff_game_id FROM lineups_ord GROUP BY eff_game_id
  HAVING max(global_rn) - min(global_rn) + 1 <> count(*)
)
WHERE eff_game_id IN (SELECT game_id FROM candidate_games)
GROUP BY eff_game_id;

INSERT INTO game_issues
SELECT c.game_id, 3, 'PAIRING_ROW_COUNT_MISMATCH',
  'pbp=' || CAST(COALESCE(p.n, 0) AS VARCHAR) || ' lineups=' || CAST(COALESCE(l.n, 0) AS VARCHAR)
FROM candidate_games c
LEFT JOIN (SELECT eff_game_id, count(*) AS n FROM pbp_ord GROUP BY ALL) p ON p.eff_game_id = c.game_id
LEFT JOIN (SELECT eff_game_id, count(*) AS n FROM lineups_ord GROUP BY ALL) l ON l.eff_game_id = c.game_id
WHERE COALESCE(p.n, 0) <> COALESCE(l.n, 0);

INSERT INTO game_issues
SELECT gid, 4, 'PAIRING_MISMATCH',
  'mismatched paired rows: ' || CAST(count(*) AS VARCHAR) || ' (first game_row_ordinal ' || CAST(min(ord) AS VARCHAR) || ')'
FROM (
  SELECT COALESCE(p.eff_game_id, l.eff_game_id) AS gid, COALESCE(p.game_row_ordinal, l.game_row_ordinal) AS ord
  FROM pbp_ord p
  FULL OUTER JOIN lineups_ord l
    ON p.eff_game_id = l.eff_game_id AND p.game_row_ordinal = l.game_row_ordinal
  WHERE p.game_id IS DISTINCT FROM l.game_id
     OR p.action_number IS DISTINCT FROM l.action_number
     OR p.period IS DISTINCT FROM l.period
     OR p.season IS DISTINCT FROM l.season
)
WHERE gid IN (SELECT game_id FROM candidate_games)
GROUP BY gid;

-- ---------- 3. Paired rows (games that passed pairing) ----------

CREATE OR REPLACE TEMP TABLE paired AS
SELECT
  p.game_id, p.season, p.order_index, p.action_number, p.period, p.clock, p.seconds_remaining,
  p.score_home, p.score_away, p.team_id, p.team_tricode,
  CASE WHEN TRIM(COALESCE(p.location, '')) IN ('h', 'v') THEN TRIM(p.location) END AS location,
  p.person_id, p.player_name, p.player_name_i, p.x_legacy, p.y_legacy, p.shot_distance,
  p.is_field_goal, p.shot_value, p.description, p.action_type, p.sub_type,
  p.is_made_shot, p.is_free_throw, p.is_turnover, p.is_substitution,
  p.filename, p.file_row_number,
  TRIM(COALESCE(p.action_type, '')) AS norm_action_type,
  [l.home_player_1, l.home_player_2, l.home_player_3, l.home_player_4, l.home_player_5] AS home_players,
  [l.away_player_1, l.away_player_2, l.away_player_3, l.away_player_4, l.away_player_5] AS away_players,
  list_sort([l.home_player_1, l.home_player_2, l.home_player_3, l.home_player_4, l.home_player_5]) AS home_sorted,
  list_sort([l.away_player_1, l.away_player_2, l.away_player_3, l.away_player_4, l.away_player_5]) AS away_sorted,
  CASE
    WHEN TRIM(COALESCE(p.action_type, '')) <> '' THEN NULL
    WHEN COALESCE(p.description, '') LIKE '%STEAL%' AND COALESCE(p.description, '') NOT LIKE '%BLOCK%' THEN 'STEAL'
    WHEN COALESCE(p.description, '') LIKE '%BLOCK%' AND COALESCE(p.description, '') NOT LIKE '%STEAL%' THEN 'BLOCK'
  END AS secondary_kind
FROM pbp_ord p
JOIN lineups_ord l ON l.eff_game_id = p.eff_game_id AND l.game_row_ordinal = p.game_row_ordinal
WHERE p.game_id IN (SELECT game_id FROM all_games WHERE game_id NOT IN (SELECT game_id FROM game_issues));

-- ---------- 4. Fold checks ----------

INSERT INTO game_issues
SELECT game_id, 5, 'FOLD_ORPHAN_BLANK',
  'blank action_type rows without STEAL/BLOCK: ' || CAST(count(*) AS VARCHAR)
  || ' (first action_number ' || CAST(arg_min(action_number, order_index) AS VARCHAR) || ')'
FROM paired WHERE norm_action_type = '' AND secondary_kind IS NULL
GROUP BY game_id;

CREATE OR REPLACE TEMP TABLE primary_key_groups AS
SELECT game_id, action_number, period, count(*) AS n,
  count(DISTINCT home_sorted) AS n_home, count(DISTINCT away_sorted) AS n_away
FROM paired WHERE norm_action_type <> ''
GROUP BY game_id, action_number, period;

INSERT INTO game_issues
SELECT game_id, 6, 'LINEUP_SWAP_AMBIGUITY',
  'same-key primary rows with different lineups at action_number ' || string_agg(CAST(action_number AS VARCHAR), ', ' ORDER BY action_number)
FROM primary_key_groups WHERE n > 1 AND (n_home > 1 OR n_away > 1)
GROUP BY game_id;

CREATE OR REPLACE TEMP TABLE secondary_links AS
SELECT s.game_id, s.order_index AS secondary_order_index, s.action_number, s.secondary_kind,
  p.order_index AS parent_order_index,
  CASE
    WHEN s.secondary_kind = 'STEAL' THEN p.norm_action_type = 'Turnover'
    WHEN s.secondary_kind = 'BLOCK' THEN p.norm_action_type IN ('Missed Shot', 'Heave')
    ELSE false
  END AS compatible
FROM paired s
LEFT JOIN paired p
  ON p.game_id = s.game_id AND p.action_number = s.action_number AND p.period = s.period AND p.norm_action_type <> ''
WHERE s.secondary_kind IS NOT NULL;

CREATE OR REPLACE TEMP TABLE secondary_parent_counts AS
SELECT game_id, secondary_order_index, action_number, secondary_kind,
  count(*) FILTER (WHERE compatible) AS n_compatible,
  min(parent_order_index) FILTER (WHERE compatible) AS parent_order_index
FROM secondary_links
GROUP BY ALL;

INSERT INTO game_issues
SELECT game_id, 7, 'FOLD_ORPHAN_SECONDARY',
  'secondary rows without a compatible parent at action_number ' || string_agg(CAST(action_number AS VARCHAR), ', ' ORDER BY secondary_order_index)
FROM secondary_parent_counts WHERE n_compatible = 0
GROUP BY game_id;

INSERT INTO game_issues
SELECT game_id, 8, 'FOLD_AMBIGUOUS_PARENT',
  'secondary rows with >1 compatible parent at action_number ' || string_agg(CAST(action_number AS VARCHAR), ', ' ORDER BY secondary_order_index)
FROM secondary_parent_counts WHERE n_compatible > 1
GROUP BY game_id;

INSERT INTO game_issues
SELECT game_id, 9, 'FOLD_DUPLICATE_SECONDARY',
  'parents with >1 ' || string_agg(DISTINCT secondary_kind, '/') || ' at action_number ' || string_agg(DISTINCT CAST(action_number AS VARCHAR), ', ')
FROM (
  SELECT game_id, parent_order_index, any_value(action_number) AS action_number, secondary_kind
  FROM secondary_parent_counts WHERE n_compatible = 1
  GROUP BY game_id, parent_order_index, secondary_kind
  HAVING count(*) > 1
)
GROUP BY game_id;

INSERT INTO game_issues
SELECT game_id, 10, 'FOLD_DUPLICATE_ACTION',
  'duplicate primary action_number ' || string_agg(CAST(action_number AS VARCHAR), ', ' ORDER BY action_number)
FROM (
  SELECT game_id, action_number FROM paired WHERE norm_action_type <> ''
  GROUP BY game_id, action_number HAVING count(*) > 1
)
GROUP BY game_id;

INSERT INTO game_issues
SELECT game_id, 11, 'CLOCK_OUT_OF_BOUNDS',
  'rows with out-of-bounds seconds_remaining: ' || CAST(count(*) AS VARCHAR)
  || ' (first action_number ' || CAST(arg_min(action_number, order_index) AS VARCHAR) || ')'
FROM paired
WHERE NOT COALESCE(
  seconds_remaining >= 0
  AND ((period <= 4 AND seconds_remaining <= 720) OR (period >= 5 AND seconds_remaining <= 300)),
  false)
GROUP BY game_id;

-- ---------- 5. Fold secondaries onto parents + event-semantic running score ----------

CREATE OR REPLACE TEMP TABLE fold_ok_games AS
SELECT DISTINCT game_id FROM paired WHERE game_id NOT IN (SELECT game_id FROM game_issues);

CREATE OR REPLACE TEMP TABLE secondary_attach AS
SELECT c.game_id, c.parent_order_index,
  max(s.person_id) FILTER (WHERE c.secondary_kind = 'STEAL' AND s.person_id > 0) AS steal_person_id,
  max(s.person_id) FILTER (WHERE c.secondary_kind = 'BLOCK' AND s.person_id > 0) AS block_person_id,
  string_agg(s.description, ' | ' ORDER BY s.order_index) AS secondary_description,
  bool_or(s.home_sorted IS DISTINCT FROM p.home_sorted OR s.away_sorted IS DISTINCT FROM p.away_sorted) AS lineup_conflict
FROM secondary_parent_counts c
JOIN paired s ON s.game_id = c.game_id AND s.order_index = c.secondary_order_index
JOIN paired p ON p.game_id = c.game_id AND p.order_index = c.parent_order_index
WHERE c.n_compatible = 1 AND c.game_id IN (SELECT game_id FROM fold_ok_games)
GROUP BY c.game_id, c.parent_order_index;

CREATE OR REPLACE TEMP TABLE game_teams AS
SELECT game_id,
  min(team_id) FILTER (WHERE location = 'h' AND team_id > 0) AS home_team_id,
  min(team_tricode) FILTER (WHERE location = 'h' AND team_id > 0 AND TRIM(COALESCE(team_tricode, '')) <> '') AS home_tricode,
  min(team_id) FILTER (WHERE location = 'v' AND team_id > 0) AS away_team_id,
  min(team_tricode) FILTER (WHERE location = 'v' AND team_id > 0 AND TRIM(COALESCE(team_tricode, '')) <> '') AS away_tricode
FROM paired WHERE game_id IN (SELECT game_id FROM fold_ok_games)
GROUP BY game_id;

CREATE OR REPLACE TEMP TABLE folded_all AS
WITH base AS (
  SELECT p.*, t.home_team_id, t.away_team_id,
    CASE
      WHEN NOT COALESCE(p.is_free_throw, false) THEN false
      WHEN regexp_matches(TRIM(p.description), '^MISS([[:space:]]|$)') THEN false
      WHEN regexp_matches(TRIM(p.description), '[(][1-9][0-9]* PTS[)]$') THEN true
    END AS explicit_ft_made,
    LEAD(p.norm_action_type) OVER period_order = 'Rebound'
      AND LEAD(p.seconds_remaining) OVER period_order = p.seconds_remaining AS same_clock_rebound,
    LEAD(CASE WHEN p.norm_action_type <> 'Substitution'
      THEN struct_pack(action_type := p.norm_action_type, seconds_remaining := p.seconds_remaining)
    END IGNORE NULLS) OVER period_order AS next_non_substitution,
    CASE WHEN regexp_full_match(TRIM(p.score_home), '[0-9]+') THEN TRY_CAST(p.score_home AS INTEGER) END AS snapshot_home,
    CASE WHEN regexp_full_match(TRIM(p.score_away), '[0-9]+') THEN TRY_CAST(p.score_away AS INTEGER) END AS snapshot_away,
    CASE WHEN p.location = 'h' THEN t.home_team_id WHEN p.location = 'v' THEN t.away_team_id END AS scoring_team_id,
    a.steal_person_id, a.block_person_id, a.secondary_description,
    COALESCE(a.lineup_conflict, false) AS lineup_conflict
  FROM paired p
  JOIN game_teams t USING (game_id)
  LEFT JOIN secondary_attach a ON a.game_id = p.game_id AND a.parent_order_index = p.order_index
  WHERE p.game_id IN (SELECT game_id FROM fold_ok_games) AND p.norm_action_type <> ''
  WINDOW period_order AS (PARTITION BY p.game_id, p.period ORDER BY p.order_index)
), outcomes AS (
  SELECT *,
    COALESCE(explicit_ft_made, CASE
      WHEN same_clock_rebound AND TRIM(COALESCE(score_home, '')) = '' AND TRIM(COALESCE(score_away, '')) = '' THEN false
      WHEN snapshot_home IS NOT NULL AND snapshot_away IS NOT NULL
        AND NOT COALESCE(next_non_substitution.action_type = 'Rebound'
          AND next_non_substitution.seconds_remaining = seconds_remaining, false) THEN true
    END) AS ft_made
  FROM base
), event_points AS (
  SELECT *, CASE
    WHEN COALESCE(is_free_throw, false) THEN CASE WHEN ft_made THEN 1 ELSE 0 END
    WHEN COALESCE(is_made_shot, false) THEN COALESCE(shot_value, 0)
    ELSE 0
  END AS points
  FROM outcomes
), pts AS (
  SELECT *,
    CASE WHEN location = 'h' THEN points ELSE 0 END AS row_pts_home,
    CASE WHEN location = 'v' THEN points ELSE 0 END AS row_pts_away
  FROM event_points
), run AS (
  SELECT *,
    SUM(row_pts_home) OVER w AS post_score_home,
    SUM(row_pts_away) OVER w AS post_score_away
  FROM pts
  WINDOW w AS (PARTITION BY game_id ORDER BY order_index ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)
)
SELECT *,
  COALESCE(LAG(post_score_home) OVER (PARTITION BY game_id ORDER BY order_index), 0) AS pre_score_home,
  COALESCE(LAG(post_score_away) OVER (PARTITION BY game_id ORDER BY order_index), 0) AS pre_score_away,
  CASE WHEN team_id IS NOT NULL AND team_id > 0 THEN team_id
       WHEN location = 'h' THEN home_team_id
       WHEN location = 'v' THEN away_team_id END AS resolved_team_id,
  CASE WHEN person_id IS NULL OR person_id <= 0 OR person_id = home_team_id OR person_id = away_team_id THEN NULL
       ELSE person_id END AS norm_person_id
FROM run;

-- ---------- 6. Free throw and possession reconciliation ----------

-- A generic description needs both event and possession evidence. A blank scoreboard alone
-- cannot prove a miss. A populated scoreboard must account for the point at the attempt,
-- after allowing for known events since the previous complete snapshot. An intervening
-- substitution cannot establish a miss or hide a rebound that contradicts a make.
INSERT INTO game_issues
WITH generic_fts AS (
  SELECT * FROM folded_all WHERE explicit_ft_made IS NULL
), score_changes AS (
  SELECT game_id, order_index,
    snapshot_home - COALESCE(LAG(snapshot_home) OVER w, 0)
      = post_score_home - COALESCE(LAG(post_score_home) OVER w, 0)
    AND snapshot_away - COALESCE(LAG(snapshot_away) OVER w, 0)
      = post_score_away - COALESCE(LAG(post_score_away) OVER w, 0) AS agrees
  FROM folded_all
  WHERE game_id IN (SELECT game_id FROM generic_fts)
    AND snapshot_home IS NOT NULL AND snapshot_away IS NOT NULL
  WINDOW w AS (PARTITION BY game_id ORDER BY order_index)
), ft_possessions AS (
  -- Keep every covering row for the ambiguity check, including other offenses.
  SELECT r.*
  FROM raw_possessions r
  SEMI JOIN generic_fts f ON r.game_id = f.game_id AND r.period = f.period
    AND f.order_index BETWEEN r.start_order_index AND r.end_order_index
), checked_possessions AS (
  SELECT f.game_id, f.action_number,
    r.offense_team_id = f.scoring_team_id
      AND r.defense_team_id = CASE WHEN f.location = 'h' THEN f.away_team_id ELSE f.home_team_id END
      -- Points in uncounted possessions would be omitted from the lineup stints.
      AND (r.count_as_possession IS TRUE OR (r.points = 0 AND f.ft_made IS FALSE))
      AND r.points = SUM(f.points) FILTER (WHERE r.offense_team_id = f.scoring_team_id) OVER possession
      AND bool_and(f.ft_made IS NOT NULL) FILTER (WHERE r.offense_team_id = f.scoring_team_id) OVER possession AS agrees
  FROM ft_possessions r
  JOIN folded_all f ON r.game_id = f.game_id AND r.period = f.period
    AND f.order_index BETWEEN r.start_order_index AND r.end_order_index
  WINDOW possession AS (PARTITION BY r.filename, r.file_row_number)
  QUALIFY f.explicit_ft_made IS NULL
), unresolved AS (
  SELECT f.game_id, f.order_index, f.action_number
  FROM generic_fts f
  LEFT JOIN score_changes s ON s.game_id = f.game_id AND s.order_index = f.order_index
  LEFT JOIN checked_possessions r ON r.game_id = f.game_id AND r.action_number = f.action_number
  GROUP BY f.game_id, f.order_index, f.action_number, f.ft_made, f.team_id, f.scoring_team_id, s.agrees
  HAVING f.ft_made IS NULL OR (f.ft_made AND NOT COALESCE(s.agrees, false))
    OR (f.team_id > 0 AND f.team_id IS DISTINCT FROM f.scoring_team_id)
    OR count(r.action_number) <> 1 OR NOT COALESCE(bool_and(r.agrees), false)
)
SELECT game_id, 12, 'FREE_THROW_UNRESOLVED',
  'unresolved free throws at action_number ' || string_agg(CAST(action_number AS VARCHAR), ', ' ORDER BY order_index)
FROM unresolved GROUP BY game_id;

CREATE OR REPLACE TEMP TABLE game_finals AS
SELECT f.game_id, t.home_team_id, t.home_tricode, t.away_team_id, t.away_tricode,
  CAST(arg_max(f.post_score_home, f.order_index) AS INTEGER) AS final_score_home,
  CAST(arg_max(f.post_score_away, f.order_index) AS INTEGER) AS final_score_away,
  CAST(count(*) FILTER (WHERE
       (NULLIF(TRIM(COALESCE(f.score_home, '')), '') IS NOT NULL
         AND TRY_CAST(TRIM(f.score_home) AS INTEGER) IS DISTINCT FROM f.post_score_home)
    OR (NULLIF(TRIM(COALESCE(f.score_away, '')), '') IS NOT NULL
         AND TRY_CAST(TRIM(f.score_away) AS INTEGER) IS DISTINCT FROM f.post_score_away)
  ) AS INTEGER) AS upstream_score_drift_count,
  CAST(count(*) FILTER (WHERE f.norm_action_type = 'Heave') AS INTEGER) AS excluded_heave_count
FROM folded_all f
JOIN game_teams t USING (game_id)
GROUP BY ALL;

CREATE OR REPLACE TEMP TABLE possession_totals AS
SELECT f.game_id,
  CAST(COALESCE(sum(r.points) FILTER (WHERE r.offense_team_id = f.home_team_id), 0) AS INTEGER) AS poss_pts_home,
  CAST(COALESCE(sum(r.points) FILTER (WHERE r.offense_team_id = f.away_team_id), 0) AS INTEGER) AS poss_pts_away
FROM game_finals f
LEFT JOIN raw_possessions r ON r.game_id = f.game_id
GROUP BY f.game_id;

INSERT INTO game_issues
SELECT f.game_id, 13, 'POSSESSION_SCORE_MISMATCH',
  'event score ' || CAST(f.final_score_home AS VARCHAR) || '-' || CAST(f.final_score_away AS VARCHAR)
  || ' vs possessions ' || CAST(p.poss_pts_home AS VARCHAR) || '-' || CAST(p.poss_pts_away AS VARCHAR)
FROM game_finals f JOIN possession_totals p USING (game_id)
WHERE f.home_team_id IS NULL OR f.away_team_id IS NULL
   OR f.final_score_home <> p.poss_pts_home OR f.final_score_away <> p.poss_pts_away;

-- ---------- 7. Outputs ----------

CREATE OR REPLACE TEMP TABLE game_statuses AS
SELECT g.game_id,
  CASE WHEN i.code IS NULL THEN 'ok' WHEN i.code = 'pending' THEN 'pending' ELSE 'quarantined' END AS status,
  CASE WHEN i.code IS NULL OR i.code = 'pending' THEN NULL ELSE i.code END AS code,
  COALESCE(i.detail, '') AS detail
FROM all_games g
LEFT JOIN (
  SELECT game_id, arg_min(code, priority) AS code, arg_min(detail, priority) AS detail
  FROM game_issues GROUP BY game_id
) i USING (game_id)
ORDER BY g.game_id;

CREATE OR REPLACE TEMP TABLE ok_games AS SELECT game_id FROM game_statuses WHERE status = 'ok';

CREATE OR REPLACE TEMP TABLE folded_plays AS
SELECT
  game_id,
  CAST(action_number AS INTEGER) AS action_number,
  CAST(order_index AS INTEGER) AS order_index,
  CAST(period AS INTEGER) AS period,
  COALESCE(clock, '') AS clock,
  CAST(seconds_remaining AS DOUBLE) AS seconds_remaining,
  CAST(resolved_team_id AS BIGINT) AS team_id,
  location,
  CAST(norm_person_id AS BIGINT) AS person_id,
  NULLIF(TRIM(COALESCE(player_name, '')), '') AS player_name,
  NULLIF(TRIM(COALESCE(player_name_i, '')), '') AS player_name_i,
  COALESCE(description, '') AS description,
  norm_action_type AS action_type,
  COALESCE(sub_type, '') AS sub_type,
  CAST(COALESCE(is_field_goal, 0) AS INTEGER) AS is_field_goal,
  COALESCE(is_made_shot, false) AS is_made_shot,
  COALESCE(is_free_throw, false) AS is_free_throw,
  ft_made,
  COALESCE(is_turnover, false) AS is_turnover,
  COALESCE(is_substitution, false) AS is_substitution,
  CAST(shot_value AS INTEGER) AS shot_value,
  CAST(x_legacy AS DOUBLE) AS x_legacy,
  CAST(y_legacy AS DOUBLE) AS y_legacy,
  CAST(shot_distance AS DOUBLE) AS shot_distance,
  CAST(row_pts_home AS INTEGER) AS row_pts_home,
  CAST(row_pts_away AS INTEGER) AS row_pts_away,
  CAST(pre_score_home AS INTEGER) AS pre_score_home,
  CAST(pre_score_away AS INTEGER) AS pre_score_away,
  CAST(post_score_home AS INTEGER) AS post_score_home,
  CAST(post_score_away AS INTEGER) AS post_score_away,
  CAST(steal_person_id AS BIGINT) AS steal_person_id,
  CAST(block_person_id AS BIGINT) AS block_person_id,
  secondary_description,
  lineup_conflict,
  home_players,
  away_players,
  CAST(home_team_id AS BIGINT) AS home_team_id,
  CAST(away_team_id AS BIGINT) AS away_team_id
FROM folded_all
WHERE game_id IN (SELECT game_id FROM ok_games)
ORDER BY game_id, order_index;

CREATE OR REPLACE TEMP TABLE game_meta AS
SELECT game_id,
  CAST(home_team_id AS BIGINT) AS home_team_id, home_tricode,
  CAST(away_team_id AS BIGINT) AS away_team_id, away_tricode,
  final_score_home, final_score_away, upstream_score_drift_count, excluded_heave_count
FROM game_finals
WHERE game_id IN (SELECT game_id FROM ok_games)
ORDER BY game_id;

-- Per-team roster (every paired row, primaries and secondaries) for assist-name resolution.
CREATE OR REPLACE TEMP TABLE roster AS
SELECT DISTINCT p.game_id,
  CAST(CASE WHEN p.team_id > 0 THEN p.team_id
            WHEN p.location = 'h' THEN m.home_team_id
            WHEN p.location = 'v' THEN m.away_team_id END AS BIGINT) AS team_id,
  CAST(p.person_id AS BIGINT) AS person_id,
  NULLIF(TRIM(COALESCE(p.player_name, '')), '') AS player_name,
  NULLIF(TRIM(COALESCE(p.player_name_i, '')), '') AS player_name_i
FROM paired p
JOIN game_meta m USING (game_id)
WHERE p.person_id > 0 AND p.person_id NOT IN (m.home_team_id, m.away_team_id)
  AND NULLIF(TRIM(COALESCE(p.player_name, '')), '') IS NOT NULL
ORDER BY ALL;
