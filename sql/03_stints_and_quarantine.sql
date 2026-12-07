-- 03_stints_and_quarantine.sql
-- Inputs : folded_plays, raw_possessions, ok_games.
-- Outputs: stint_rows, stints, possession_stints, game_quarantine.
-- Team-5 lineup stints (never 10-man keys), built after folding from non-substitution rows only.

CREATE OR REPLACE TEMP TABLE stint_rows AS
WITH team_rows AS (
  SELECT game_id, order_index, action_number, period, home_team_id AS team_id, home_players AS raw_players
  FROM folded_plays WHERE NOT is_substitution
  UNION ALL
  SELECT game_id, order_index, action_number, period, away_team_id AS team_id, away_players AS raw_players
  FROM folded_plays WHERE NOT is_substitution
), keyed AS (
  SELECT *,
    list_sort(raw_players) AS sorted_players,
    len(list_distinct(list_filter(raw_players, lambda x: x IS NOT NULL AND x > 0))) AS distinct_valid
  FROM team_rows
), flagged AS (
  SELECT *,
    distinct_valid = 5 AS verified,
    array_to_string(list_transform(sorted_players, lambda x: COALESCE(CAST(x AS VARCHAR), '0')), '-') AS lineup_key
  FROM keyed
), breaks AS (
  SELECT *,
    CASE WHEN LAG(period) OVER w IS DISTINCT FROM period
           OR LAG(lineup_key) OVER w IS DISTINCT FROM lineup_key
           OR LAG(verified) OVER w IS DISTINCT FROM verified
         THEN 1 ELSE 0 END AS is_break
  FROM flagged
  WINDOW w AS (PARTITION BY game_id, team_id ORDER BY order_index)
)
SELECT *,
  SUM(is_break) OVER (PARTITION BY game_id, team_id ORDER BY order_index ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS stint_no
FROM breaks;

CREATE OR REPLACE TEMP TABLE stint_spans AS
SELECT game_id, team_id, stint_no,
  any_value(period) AS period,
  any_value(lineup_key) AS lineup_key,
  list_transform(any_value(sorted_players), lambda x: CAST(COALESCE(x, 0) AS BIGINT)) AS player_ids,
  bool_and(verified) AS verified,
  CASE WHEN bool_and(verified) THEN NULL ELSE 'DUPLICATE_OR_MISSING_PLAYER' END AS quarantine_reason,
  min(order_index) AS start_order_index,
  max(order_index) AS end_order_index,
  arg_min(action_number, order_index) AS start_action_number,
  arg_max(action_number, order_index) AS end_action_number
FROM stint_rows
GROUP BY game_id, team_id, stint_no;

-- Each counted possession is assigned once per side to the stint on the floor at end_order_index:
-- the last stint of that (game, period, team) starting at or before end_order_index, else the first later one.
CREATE OR REPLACE TEMP TABLE ok_possessions AS
SELECT ROW_NUMBER() OVER (ORDER BY filename, file_row_number) AS poss_uid,
  game_id, CAST(period AS INTEGER) AS period, CAST(possession_number AS INTEGER) AS possession_number,
  CAST(offense_team_id AS BIGINT) AS offense_team_id, CAST(defense_team_id AS BIGINT) AS defense_team_id,
  CAST(start_order_index AS INTEGER) AS start_order_index, CAST(end_order_index AS INTEGER) AS end_order_index,
  CAST(COALESCE(points, 0) AS INTEGER) AS points
FROM raw_possessions
WHERE count_as_possession = true AND game_id IN (SELECT game_id FROM ok_games);

CREATE OR REPLACE TEMP TABLE possession_stints AS
WITH sides AS (
  SELECT poss_uid, game_id, period, end_order_index, points, offense_team_id AS team_id, 'off' AS side FROM ok_possessions
  UNION ALL
  SELECT poss_uid, game_id, period, end_order_index, points, defense_team_id AS team_id, 'def' AS side FROM ok_possessions
), ranked AS (
  SELECT s.*, t.stint_no, t.verified,
    ROW_NUMBER() OVER (
      PARTITION BY s.poss_uid, s.side
      ORDER BY (t.start_order_index <= s.end_order_index) DESC,
               CASE WHEN t.start_order_index <= s.end_order_index THEN -t.start_order_index ELSE t.start_order_index END
    ) AS rk
  FROM sides s
  JOIN stint_spans t ON t.game_id = s.game_id AND t.period = s.period AND t.team_id = s.team_id
)
SELECT poss_uid, game_id, period, end_order_index, points, team_id, side, stint_no, verified
FROM ranked WHERE rk = 1;

CREATE OR REPLACE TEMP TABLE stint_poss AS
SELECT t.game_id, t.team_id, t.stint_no,
  CAST(count(*) FILTER (WHERE ps.side = 'off') AS INTEGER) AS stint_off_poss,
  CAST(count(*) FILTER (WHERE ps.side = 'def') AS INTEGER) AS stint_def_poss,
  CAST(COALESCE(sum(ps.points) FILTER (WHERE ps.side = 'off'), 0) AS INTEGER) AS stint_pts_for,
  CAST(COALESCE(sum(ps.points) FILTER (WHERE ps.side = 'def'), 0) AS INTEGER) AS stint_pts_against,
  CAST(count(ps.poss_uid) AS INTEGER) AS assigned_poss
FROM stint_spans t
LEFT JOIN possession_stints ps ON ps.game_id = t.game_id AND ps.team_id = t.team_id AND ps.stint_no = t.stint_no
GROUP BY t.game_id, t.team_id, t.stint_no;

CREATE OR REPLACE TEMP TABLE team_quarantine AS
SELECT game_id, team_id,
  count(*) AS team_total_poss,
  count(*) FILTER (WHERE NOT verified) AS team_quarantined_poss
FROM possession_stints GROUP BY game_id, team_id;

CREATE OR REPLACE TEMP TABLE unit_totals AS
SELECT s.game_id, s.team_id, s.lineup_key,
  sum(p.stint_off_poss) AS off_poss, sum(p.stint_def_poss) AS def_poss,
  sum(p.stint_pts_for) AS pts_for, sum(p.stint_pts_against) AS pts_against
FROM stint_spans s JOIN stint_poss p USING (game_id, team_id, stint_no)
WHERE s.verified
GROUP BY ALL;

CREATE OR REPLACE TEMP TABLE team_verified_totals AS
SELECT game_id, team_id,
  sum(off_poss) AS off_poss, sum(def_poss) AS def_poss, sum(pts_for) AS pts_for, sum(pts_against) AS pts_against
FROM unit_totals GROUP BY ALL;

CREATE OR REPLACE TEMP TABLE stints AS
WITH j AS (
  SELECT s.*, p.stint_off_poss, p.stint_def_poss, p.stint_pts_for, p.stint_pts_against, p.assigned_poss,
    COALESCE(u.off_poss, 0) AS on_off_poss, COALESCE(u.def_poss, 0) AS on_def_poss,
    COALESCE(u.pts_for, 0) AS on_pts_for, COALESCE(u.pts_against, 0) AS on_pts_against,
    COALESCE(tv.off_poss, 0) - COALESCE(u.off_poss, 0) AS off_off_poss,
    COALESCE(tv.def_poss, 0) - COALESCE(u.def_poss, 0) AS off_def_poss,
    COALESCE(tv.pts_for, 0) - COALESCE(u.pts_for, 0) AS off_pts_for,
    COALESCE(tv.pts_against, 0) - COALESCE(u.pts_against, 0) AS off_pts_against,
    COALESCE(q.team_total_poss, 0) AS team_total_poss,
    COALESCE(q.team_quarantined_poss, 0) AS team_quarantined_poss
  FROM stint_spans s
  JOIN stint_poss p USING (game_id, team_id, stint_no)
  LEFT JOIN unit_totals u ON u.game_id = s.game_id AND u.team_id = s.team_id AND u.lineup_key = s.lineup_key AND s.verified
  LEFT JOIN team_verified_totals tv ON tv.game_id = s.game_id AND tv.team_id = s.team_id AND s.verified
  LEFT JOIN team_quarantine q ON q.game_id = s.game_id AND q.team_id = s.team_id
)
SELECT
  game_id, CAST(team_id AS BIGINT) AS team_id, CAST(stint_no AS INTEGER) AS stint_no, CAST(period AS INTEGER) AS period,
  lineup_key, player_ids, verified, quarantine_reason,
  CAST(start_order_index AS INTEGER) AS start_order_index, CAST(end_order_index AS INTEGER) AS end_order_index,
  CAST(start_action_number AS INTEGER) AS start_action_number, CAST(end_action_number AS INTEGER) AS end_action_number,
  stint_off_poss, stint_def_poss, stint_pts_for, stint_pts_against,
  CAST(stint_pts_for - stint_pts_against AS INTEGER) AS stint_plus_minus,
  CASE
    WHEN NOT verified THEN NULL
    WHEN team_total_poss > 0 AND CAST(team_quarantined_poss AS DOUBLE) / team_total_poss > 0.15 THEN NULL
    WHEN on_off_poss >= 8 AND on_def_poss >= 8 AND off_off_poss >= 8 AND off_def_poss >= 8 THEN
      (100.0 * on_pts_for / on_off_poss - 100.0 * on_pts_against / on_def_poss)
      - (100.0 * off_pts_for / off_off_poss - 100.0 * off_pts_against / off_def_poss)
  END AS on_off_net,
  CAST(on_off_poss AS INTEGER) AS on_off_poss, CAST(on_def_poss AS INTEGER) AS on_def_poss,
  CAST(off_off_poss AS INTEGER) AS off_off_poss, CAST(off_def_poss AS INTEGER) AS off_def_poss,
  CAST(CASE WHEN verified THEN 0 ELSE assigned_poss END AS INTEGER) AS quarantined_poss_count
FROM j
ORDER BY game_id, start_order_index, team_id;

CREATE OR REPLACE TEMP TABLE game_quarantine AS
SELECT g.game_id,
  CAST(count(DISTINCT ps.poss_uid) FILTER (WHERE NOT ps.verified) AS INTEGER) AS quarantined_poss_count
FROM ok_games g
LEFT JOIN possession_stints ps USING (game_id)
GROUP BY g.game_id;
