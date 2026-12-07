-- 04_metrics.sql (metric version v1-T8)
-- Inputs : folded_plays, game_meta, baked_shots, ok_possessions, stints, possession_stints.
-- Outputs: collapse_windows, collapse_window_periods, clutch_splits, metric_rows, stint_swing_candidates.

-- ---------- 1. Collapse Window ----------

CREATE OR REPLACE TEMP TABLE loser_margins AS
SELECT f.game_id, f.order_index, f.action_number, f.period,
  CASE WHEN m.final_score_home < m.final_score_away THEN m.home_team_id ELSE m.away_team_id END AS loser_team_id,
  CASE WHEN m.final_score_home < m.final_score_away
       THEN f.post_score_home - f.post_score_away
       ELSE f.post_score_away - f.post_score_home END AS loser_post_margin,
  (f.post_score_home <> f.pre_score_home OR f.post_score_away <> f.pre_score_away) AS is_scoring
FROM folded_plays f JOIN game_meta m USING (game_id);

CREATE OR REPLACE TEMP TABLE collapse_base AS
WITH agg AS (
  SELECT game_id,
    any_value(loser_team_id) AS loser_team_id,
    COALESCE(arg_max(loser_post_margin, order_index) FILTER (WHERE period <= 3), 0) AS q4_open_margin,
    GREATEST(0, max(loser_post_margin)) AS peak_game_lead,
    max(loser_post_margin) FILTER (WHERE period = 4) AS max_q4_margin,
    min(order_index) FILTER (WHERE period = 4) AS first_q4_order_index,
    max(order_index) AS last_order_index
  FROM loser_margins GROUP BY game_id
)
SELECT a.*, GREATEST(a.q4_open_margin, COALESCE(a.max_q4_margin, a.q4_open_margin)) AS peak_q4_lead,
  m.final_score_home, m.final_score_away
FROM agg a JOIN game_meta m USING (game_id);

CREATE OR REPLACE TEMP TABLE collapse_windows AS
WITH anchor AS (
  SELECT b.game_id,
    arg_max(l.order_index, l.order_index) AS peak_order_index,
    arg_max(l.action_number, l.order_index) AS peak_action_number
  FROM collapse_base b
  JOIN loser_margins l ON l.game_id = b.game_id
  WHERE l.period = 4 AND l.is_scoring AND l.loser_post_margin = b.peak_q4_lead
  GROUP BY b.game_id
), w AS (
  SELECT b.*,
    (b.final_score_home <> b.final_score_away AND b.peak_q4_lead >= 8) AS collapse_detected,
    a.peak_order_index, a.peak_action_number,
    CASE WHEN a.peak_order_index IS NOT NULL
         THEN (SELECT min(f.order_index) FROM folded_plays f WHERE f.game_id = b.game_id AND f.order_index > a.peak_order_index)
         ELSE b.first_q4_order_index END AS raw_start_order_index
  FROM collapse_base b LEFT JOIN anchor a USING (game_id)
)
SELECT w.game_id,
  'v1-T8' AS metric_version,
  CAST(w.loser_team_id AS BIGINT) AS loser_team_id,
  CAST(w.q4_open_margin AS INTEGER) AS q4_open_margin,
  CAST(w.peak_q4_lead AS INTEGER) AS peak_q4_lead,
  CAST(w.peak_game_lead AS INTEGER) AS peak_game_lead,
  w.collapse_detected AND w.raw_start_order_index IS NOT NULL AS collapse_detected,
  CASE WHEN w.collapse_detected AND w.raw_start_order_index IS NOT NULL THEN CAST(w.peak_action_number AS INTEGER) END AS peak_action_number,
  CASE WHEN w.collapse_detected AND w.raw_start_order_index IS NOT NULL THEN CAST(w.peak_order_index AS INTEGER) END AS peak_order_index,
  CASE WHEN w.collapse_detected AND w.raw_start_order_index IS NOT NULL THEN CAST(w.raw_start_order_index AS INTEGER) END AS collapse_start_order_index,
  CASE WHEN w.collapse_detected AND w.raw_start_order_index IS NOT NULL THEN CAST(w.last_order_index AS INTEGER) END AS collapse_end_order_index
FROM w
ORDER BY w.game_id;

CREATE OR REPLACE TEMP TABLE collapse_window_bounds AS
SELECT c.game_id, c.collapse_start_order_index, c.collapse_end_order_index,
  CAST(s.action_number AS INTEGER) AS start_action_number,
  CAST(e.action_number AS INTEGER) AS end_action_number
FROM collapse_windows c
JOIN folded_plays s ON s.game_id = c.game_id AND s.order_index = c.collapse_start_order_index
JOIN folded_plays e ON e.game_id = c.game_id AND e.order_index = c.collapse_end_order_index
WHERE c.collapse_detected;

CREATE OR REPLACE TEMP TABLE collapse_window_periods AS
SELECT f.game_id, CAST(f.period AS INTEGER) AS period,
  CAST(arg_min(f.action_number, f.order_index) AS INTEGER) AS start_action_number,
  CAST(arg_max(f.action_number, f.order_index) AS INTEGER) AS end_action_number
FROM folded_plays f
JOIN collapse_windows c ON c.game_id = f.game_id AND c.collapse_detected
WHERE f.period >= 4 AND f.order_index BETWEEN c.collapse_start_order_index AND c.collapse_end_order_index
GROUP BY f.game_id, f.period
ORDER BY f.game_id, f.period;

-- ---------- 2. Clutch splits (strictly pre-action margin <= 5, final 5:00; Q4 and OT separately) ----------

CREATE OR REPLACE TEMP TABLE clutch_splits AS
WITH segs AS (
  SELECT DISTINCT game_id, CASE WHEN period = 4 THEN 'Q4' ELSE 'OT' END AS segment
  FROM folded_plays WHERE period >= 4
), teams AS (
  SELECT game_id, home_team_id AS team_id, true AS is_home FROM game_meta
  UNION ALL
  SELECT game_id, away_team_id AS team_id, false AS is_home FROM game_meta
), clutch AS (
  SELECT *, CASE WHEN period = 4 THEN 'Q4' ELSE 'OT' END AS segment
  FROM folded_plays
  WHERE period >= 4 AND ABS(pre_score_home - pre_score_away) <= 5 AND seconds_remaining <= 300
)
SELECT s.game_id, CAST(t.team_id AS BIGINT) AS team_id, s.segment,
  CAST(count(c.order_index) FILTER (WHERE c.team_id = t.team_id AND c.is_field_goal = 1) AS INTEGER) AS fga,
  CAST(count(c.order_index) FILTER (WHERE c.team_id = t.team_id AND c.is_field_goal = 1 AND c.is_made_shot) AS INTEGER) AS fgm,
  CAST(count(c.order_index) FILTER (WHERE c.team_id = t.team_id AND c.is_field_goal = 1 AND c.shot_value = 3) AS INTEGER) AS fg3a,
  CAST(count(c.order_index) FILTER (WHERE c.team_id = t.team_id AND c.is_field_goal = 1 AND c.shot_value = 3 AND c.is_made_shot) AS INTEGER) AS fg3m,
  CAST(count(c.order_index) FILTER (WHERE c.team_id = t.team_id AND c.is_turnover) AS INTEGER) AS tov,
  CAST(COALESCE(sum(CASE WHEN t.is_home THEN c.row_pts_home ELSE c.row_pts_away END), 0) AS INTEGER) AS pts
FROM segs s
JOIN teams t ON t.game_id = s.game_id
LEFT JOIN clutch c ON c.game_id = s.game_id AND c.segment = s.segment
GROUP BY s.game_id, t.team_id, t.is_home, s.segment
ORDER BY s.game_id, CASE s.segment WHEN 'Q4' THEN 0 ELSE 1 END, t.is_home DESC;

-- ---------- 3. Finding-catalog metric rows (loser team: Q1-Q3 baseline vs Collapse Window) ----------

CREATE OR REPLACE TEMP TABLE metric_scopes AS
SELECT c.game_id, c.loser_team_id, c.collapse_detected, c.collapse_start_order_index, c.collapse_end_order_index
FROM collapse_windows c;

CREATE OR REPLACE TEMP TABLE metric_rows AS
WITH shot_scoped AS (
  SELECT s.*, m.collapse_detected,
    s.period <= 3 AS in_q1q3,
    COALESCE(s.order_index BETWEEN m.collapse_start_order_index AND m.collapse_end_order_index, false) AS in_collapse
  FROM baked_shots s JOIN metric_scopes m ON m.game_id = s.game_id AND s.team_id = m.loser_team_id
), shot_agg AS (
  SELECT game_id,
    count(*) FILTER (WHERE in_q1q3 AND zone = 'rim') AS q1q3_rim_fga,
    count(*) FILTER (WHERE in_q1q3 AND zone = 'midrange') AS q1q3_midrange_fga,
    count(*) FILTER (WHERE in_q1q3 AND zone IN ('rim', 'non_rim_paint', 'midrange', 'corner_3', 'above_break_3')) AS q1q3_eligible_hc_fga,
    count(*) FILTER (WHERE in_q1q3 AND zone IN ('corner_3', 'above_break_3')) AS q1q3_three_fga,
    count(*) FILTER (WHERE in_q1q3 AND zone IN ('corner_3', 'above_break_3') AND is_made) AS q1q3_three_fgm,
    count(*) FILTER (WHERE in_q1q3 AND is_made) AS q1q3_total_fgm,
    count(*) FILTER (WHERE in_q1q3 AND is_made AND is_assisted_sql) AS q1q3_assisted_fgm,
    count(*) FILTER (WHERE in_collapse AND zone = 'rim') AS collapse_rim_fga,
    count(*) FILTER (WHERE in_collapse AND zone = 'midrange') AS collapse_midrange_fga,
    count(*) FILTER (WHERE in_collapse AND zone IN ('rim', 'non_rim_paint', 'midrange', 'corner_3', 'above_break_3')) AS collapse_eligible_hc_fga,
    count(*) FILTER (WHERE in_collapse AND zone IN ('corner_3', 'above_break_3')) AS collapse_three_fga,
    count(*) FILTER (WHERE in_collapse AND zone IN ('corner_3', 'above_break_3') AND is_made) AS collapse_three_fgm,
    count(*) FILTER (WHERE in_collapse AND is_made) AS collapse_total_fgm,
    count(*) FILTER (WHERE in_collapse AND is_made AND is_assisted_sql) AS collapse_assisted_fgm
  FROM shot_scoped GROUP BY game_id
), tov_agg AS (
  SELECT f.game_id,
    count(*) FILTER (WHERE f.period <= 3) AS q1q3_tov,
    count(*) FILTER (WHERE f.period <= 3 AND f.steal_person_id IS NOT NULL) AS q1q3_live_ball_tov,
    count(*) FILTER (WHERE f.period <= 3 AND f.steal_person_id IS NULL) AS q1q3_dead_ball_tov,
    count(*) FILTER (WHERE f.order_index BETWEEN m.collapse_start_order_index AND m.collapse_end_order_index) AS collapse_tov,
    count(*) FILTER (WHERE f.order_index BETWEEN m.collapse_start_order_index AND m.collapse_end_order_index AND f.steal_person_id IS NOT NULL) AS collapse_live_ball_tov,
    count(*) FILTER (WHERE f.order_index BETWEEN m.collapse_start_order_index AND m.collapse_end_order_index AND f.steal_person_id IS NULL) AS collapse_dead_ball_tov
  FROM folded_plays f JOIN metric_scopes m ON m.game_id = f.game_id AND f.team_id = m.loser_team_id
  WHERE f.is_turnover
  GROUP BY f.game_id
), poss_agg AS (
  SELECT p.game_id,
    count(*) FILTER (WHERE p.period <= 3) AS q1q3_off_poss,
    count(*) FILTER (WHERE p.end_order_index BETWEEN m.collapse_start_order_index AND m.collapse_end_order_index) AS collapse_off_poss
  FROM ok_possessions p JOIN metric_scopes m ON m.game_id = p.game_id AND p.offense_team_id = m.loser_team_id
  GROUP BY p.game_id
)
SELECT m.game_id, m.loser_team_id, m.collapse_detected, m.collapse_start_order_index, m.collapse_end_order_index,
  CAST(COALESCE(s.q1q3_rim_fga, 0) AS INTEGER) AS q1q3_rim_fga,
  CAST(COALESCE(s.q1q3_midrange_fga, 0) AS INTEGER) AS q1q3_midrange_fga,
  CAST(COALESCE(s.q1q3_eligible_hc_fga, 0) AS INTEGER) AS q1q3_eligible_hc_fga,
  CAST(COALESCE(s.q1q3_three_fga, 0) AS INTEGER) AS q1q3_three_fga,
  CAST(COALESCE(s.q1q3_three_fgm, 0) AS INTEGER) AS q1q3_three_fgm,
  CAST(COALESCE(s.q1q3_total_fgm, 0) AS INTEGER) AS q1q3_total_fgm,
  CAST(COALESCE(s.q1q3_assisted_fgm, 0) AS INTEGER) AS q1q3_assisted_fgm,
  CAST(COALESCE(t.q1q3_tov, 0) AS INTEGER) AS q1q3_tov,
  CAST(COALESCE(t.q1q3_live_ball_tov, 0) AS INTEGER) AS q1q3_live_ball_tov,
  CAST(COALESCE(t.q1q3_dead_ball_tov, 0) AS INTEGER) AS q1q3_dead_ball_tov,
  CAST(COALESCE(p.q1q3_off_poss, 0) AS INTEGER) AS q1q3_off_poss,
  CAST(COALESCE(s.collapse_rim_fga, 0) AS INTEGER) AS collapse_rim_fga,
  CAST(COALESCE(s.collapse_midrange_fga, 0) AS INTEGER) AS collapse_midrange_fga,
  CAST(COALESCE(s.collapse_eligible_hc_fga, 0) AS INTEGER) AS collapse_eligible_hc_fga,
  CAST(COALESCE(s.collapse_three_fga, 0) AS INTEGER) AS collapse_three_fga,
  CAST(COALESCE(s.collapse_three_fgm, 0) AS INTEGER) AS collapse_three_fgm,
  CAST(COALESCE(s.collapse_total_fgm, 0) AS INTEGER) AS collapse_total_fgm,
  CAST(COALESCE(s.collapse_assisted_fgm, 0) AS INTEGER) AS collapse_assisted_fgm,
  CAST(COALESCE(t.collapse_tov, 0) AS INTEGER) AS collapse_tov,
  CAST(COALESCE(t.collapse_live_ball_tov, 0) AS INTEGER) AS collapse_live_ball_tov,
  CAST(COALESCE(t.collapse_dead_ball_tov, 0) AS INTEGER) AS collapse_dead_ball_tov,
  CAST(COALESCE(p.collapse_off_poss, 0) AS INTEGER) AS collapse_off_poss
FROM metric_scopes m
LEFT JOIN shot_agg s USING (game_id)
LEFT JOIN tov_agg t USING (game_id)
LEFT JOIN poss_agg p USING (game_id)
ORDER BY m.game_id;

-- Verified loser stints overlapping the Collapse Window, scored on Collapse-window possessions only.
CREATE OR REPLACE TEMP TABLE stint_swing_candidates AS
WITH cand AS (
  SELECT s.*, m.collapse_start_order_index, m.collapse_end_order_index
  FROM stints s JOIN metric_scopes m ON m.game_id = s.game_id AND s.team_id = m.loser_team_id
  WHERE m.collapse_detected AND s.verified
    AND s.end_order_index >= m.collapse_start_order_index AND s.start_order_index <= m.collapse_end_order_index
), scored AS (
  SELECT c.game_id, c.team_id, c.stint_no, c.period, c.lineup_key, c.player_ids,
    c.start_order_index, c.end_order_index, c.start_action_number, c.end_action_number,
    GREATEST(c.start_order_index, c.collapse_start_order_index) AS collapse_span_start_order_index,
    LEAST(c.end_order_index, c.collapse_end_order_index) AS collapse_span_end_order_index,
    CAST(count(ps.poss_uid) FILTER (WHERE ps.side = 'off') AS INTEGER) AS collapse_stint_off_poss,
    CAST(count(ps.poss_uid) FILTER (WHERE ps.side = 'def') AS INTEGER) AS collapse_stint_def_poss,
    CAST(COALESCE(sum(ps.points) FILTER (WHERE ps.side = 'off'), 0)
       - COALESCE(sum(ps.points) FILTER (WHERE ps.side = 'def'), 0) AS INTEGER) AS collapse_stint_plus_minus
  FROM cand c
  LEFT JOIN possession_stints ps
    ON ps.game_id = c.game_id AND ps.team_id = c.team_id AND ps.stint_no = c.stint_no
   AND ps.end_order_index BETWEEN c.collapse_start_order_index AND c.collapse_end_order_index
  GROUP BY ALL
)
SELECT *,
  CAST(ROW_NUMBER() OVER (PARTITION BY game_id
    ORDER BY collapse_stint_plus_minus ASC, collapse_stint_off_poss DESC, start_order_index ASC) AS INTEGER) AS swing_rank
FROM scored
ORDER BY game_id, swing_rank;
