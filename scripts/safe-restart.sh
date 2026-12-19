#!/bin/bash
# safe-restart.sh — restart the local-jobs daemon, but refuse while any workflow run is active.
#
# A daemon restart hard-kills every in-flight child process; the fresh daemon then reaps the
# orphaned workflow runs as "cancelled". That has now interrupted three real runs (twice from
# the autonomous loop, once from a parallel session deploying an unrelated workflow). Use this
# script instead of calling `launchctl kickstart` directly, in every session and every doc.
#
# Usage:
#   scripts/safe-restart.sh            # restart, or refuse (exit 1) if a run is active
#   scripts/safe-restart.sh --force    # restart anyway, killing in-flight runs deliberately
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
DB="$REPO_DIR/data/jobs.db"
FORCE=0
if [ "${1:-}" = "--force" ]; then FORCE=1; fi

if [ -f "$DB" ]; then
  # Each active run, with how long that workflow usually takes (the average of its last ten
  # finished runs) and so roughly when it should be done, in local time.
  ACTIVE=$(/usr/bin/sqlite3 "$DB" "
    WITH active AS (
      SELECT w.id, w.workflow_name, w.started_at,
        (SELECT CAST(ROUND(AVG(d) / 60000.0) AS INTEGER) FROM (
           SELECT p.duration_ms AS d FROM workflow_runs p
           WHERE p.workflow_name = w.workflow_name AND p.duration_ms IS NOT NULL
             AND p.status IN ('success', 'skipped', 'partial')
           ORDER BY p.started_at DESC LIMIT 10)) AS usual_min
      FROM workflow_runs w WHERE w.status = 'running')
    SELECT '  ' || workflow_name || '  (run ' || id || ', started ' || strftime('%H:%M', started_at, 'localtime') ||
      CASE WHEN usual_min IS NULL THEN ''
           ELSE ', usually takes about ' || usual_min || ' min, so expect it to finish around ' ||
                strftime('%H:%M', datetime(started_at, '+' || usual_min || ' minutes'), 'localtime') END || ')'
    FROM active ORDER BY started_at;")
  if [ -n "$ACTIVE" ] && [ "$FORCE" -ne 1 ]; then
    echo "REFUSING to restart the daemon: workflow run(s) are active:" >&2
    echo "$ACTIVE" >&2
    echo "" >&2
    echo "A restart hard-kills in-flight runs (they get reaped as 'cancelled')." >&2
    echo "Wait for the run(s) to settle, cancel them via the dashboard first," >&2
    echo "or re-run with --force if interrupting them is the intent." >&2
    echo "(Long workflows are scheduled inside the quiet hours, 02:00-07:00 by default," >&2
    echo "so outside them a restart is only ever held up by something short.)" >&2
    exit 1
  fi
fi

launchctl kickstart -k "gui/$(id -u)/com.ryankrol.localjobs"
echo "daemon restarted (com.ryankrol.localjobs)"
