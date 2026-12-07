-- 02_shots_and_zones.sql
-- Inputs : folded_plays.
-- Outputs: shot_zone / shot_is_heave macros, baked_shots (field goals only; Heave rows have is_field_goal = 0).
-- Zone decision table (top to bottom, first match wins), x/y in tenths of a foot from the hoop:
--   1 y > 417.5                                       -> heave (is_heave)
--   2 x or y missing                                  -> unknown
--   3 3PT and distance < 22.0 ft                      -> unknown
--   4 3PT and |x| >= 220 and y <= 92.5                -> corner_3
--   5 3PT                                             -> above_break_3
--   6 2PT and distance <= 4.0 ft                      -> rim
--   7 2PT and |x| <= 80 and -52.5 <= y <= 137.5       -> non_rim_paint
--   8 2PT                                             -> midrange

CREATE OR REPLACE TEMP MACRO shot_dist_ft(x, y) AS
  SQRT(CAST(x AS DOUBLE) * CAST(x AS DOUBLE) + CAST(y AS DOUBLE) * CAST(y AS DOUBLE)) / 10.0;

CREATE OR REPLACE TEMP MACRO shot_zone(x, y, sv) AS
  CASE
    WHEN y IS NOT NULL AND y > 417.5 THEN 'heave'
    WHEN x IS NULL OR y IS NULL THEN 'unknown'
    WHEN sv = 3 AND shot_dist_ft(x, y) < 22.0 THEN 'unknown'
    WHEN sv = 3 AND ABS(x) >= 220 AND y <= 92.5 THEN 'corner_3'
    WHEN sv = 3 THEN 'above_break_3'
    WHEN sv = 2 AND shot_dist_ft(x, y) <= 4.0 THEN 'rim'
    WHEN sv = 2 AND ABS(x) <= 80 AND y >= -52.5 AND y <= 137.5 THEN 'non_rim_paint'
    WHEN sv = 2 THEN 'midrange'
    ELSE 'unknown'
  END;

CREATE OR REPLACE TEMP MACRO shot_is_heave(x, y, sv) AS shot_zone(x, y, sv) = 'heave';

-- @zone-macros-end

CREATE OR REPLACE TEMP TABLE baked_shots AS
SELECT
  game_id,
  action_number,
  order_index,
  period,
  seconds_remaining,
  team_id,
  person_id,
  COALESCE(player_name, '') AS player_name,
  description,
  x_legacy,
  y_legacy,
  shot_distance,
  shot_value,
  is_made_shot AS is_made,
  shot_zone(x_legacy, y_legacy, shot_value) AS zone,
  shot_is_heave(x_legacy, y_legacy, shot_value) AS is_heave,
  regexp_matches(description, '\([^()]+?\s+\d+\s+AST\)\s*$') AS is_assisted_sql
FROM folded_plays
WHERE is_field_goal = 1 AND shot_value IN (2, 3) AND team_id IS NOT NULL AND person_id IS NOT NULL
ORDER BY game_id, order_index;
