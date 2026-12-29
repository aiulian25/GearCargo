#!/usr/bin/env bash
# B03. Run from a Linux checkout with the backend CI environment active.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
export GC_FRONTEND="$PWD/frontend" PYTHONDONTWRITEBYTECODE=1 GC_BROWSER_QUEUE_TEST=1
unset TEST_DATABASE_URL DATABASE_URL
if [[ "${R01_UPGRADE_ONLY:-0}" == 1 ]]; then
    test -s "${GC_PREVIOUS_BUILD:?Point GC_PREVIOUS_BUILD at the previous release directory}/sw.js"
    export GC_PREVIOUS_BUILD="$(realpath "$GC_PREVIOUS_BUILD")"
fi
out=$(mktemp -d /tmp/gearcargo-b03.XXXXXXXX)
echo "B03 results: $out"
export GC_BUILD="$out/release" GC_BACKEND_SOCKET="$out/backend.sock"
export VITE_APP_VERSION=$(node -p "require('./frontend/package.json').version")
export VITE_GIT_SHA=$(git rev-parse HEAD)
export VITE_BUILD_DATE=$(git log -1 --format=%cI)
stop_fixture() {
    if [[ -n "${fixture:-}" ]]; then
        kill -TERM "$fixture" 2>/dev/null || true
        wait "$fixture" || true
        unset fixture
    fi
}
trap stop_fixture EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
(cd frontend && npm run build -- --outDir "$GC_BUILD") > "$out/build.log" 2>&1 || { tail "$out/build.log"; exit 1; }
profiles=(small large)
journey=performance
if [[ "${R01_UPGRADE_ONLY:-0}" == 1 ]]; then
    journey=performanceUpgrade
elif [[ "${R01_CLS_ONLY:-0}" == 1 ]]; then
    profiles=(small)
    journey=dashboardStability
elif [[ "${P06_TIMING_ONLY:-0}" == 1 ]]; then
    profiles=(large)
    journey=receiptTiming
elif [[ "${F02_LAYOUT_ONLY:-0}" == 1 ]]; then
    profiles=(small)
    journey=dashboardLayout
elif [[ "${F02_REQUESTS_ONLY:-0}" == 1 ]]; then
    profiles=(small)
    journey=dashboardRequests
elif [[ "${F02_SHORTCUTS_ONLY:-0}" == 1 ]]; then
    profiles=(small)
    journey=dashboardShortcuts
elif [[ "${F02_FORECAST_ONLY:-0}" == 1 ]]; then
    journey=dashboardForecast
elif [[ "${F03_INTERVALS_ONLY:-0}" == 1 ]]; then
    profiles=(small)
    journey=maintenanceIntervals
elif [[ "${F03_TEMPLATES_ONLY:-0}" == 1 ]]; then
    profiles=(small)
    journey=maintenanceTemplates
elif [[ "${F03_PREVIEW_ONLY:-0}" == 1 ]]; then
    profiles=(small)
    journey=maintenancePreview
elif [[ "${F03_REMINDERS_ONLY:-0}" == 1 ]]; then
    profiles=(small)
    journey=maintenanceReminders
elif [[ "${F04_INSPECTIONS_ONLY:-0}" == 1 ]]; then
    profiles=(small)
    journey=checklistInspections
elif [[ "${F04_TASKS_ONLY:-0}" == 1 || "${F04_TASK_OPTIONS_ONLY:-0}" == 1 || "${F04_WORKSHOP_ONLY:-0}" == 1 ]]; then
    profiles=(small)
    journey=inspectionTasks
fi
for profile in "${profiles[@]}"; do
    export GC_GARAGE_PROFILE="$profile" GC_BROWSER_OUTPUT="$out/$profile"
    mkdir "$GC_BROWSER_OUTPUT"
    (cd backend && exec "${PYTHON:-python}" -m tests.browser_performance_fixture) > "$out/$profile-fixture.log" 2>&1 &
    fixture=$!
    for attempt in {1..240}; do
        if [[ -S "$GC_BACKEND_SOCKET" ]]; then break; fi
        kill -0 "$fixture" || { tail "$out/$profile-fixture.log"; exit 1; }
        sleep 0.25
    done
    test -S "$GC_BACKEND_SOCKET"
    node "frontend/browser-tests/$journey.mjs" 2>&1 | tee "$out/$profile.log"
    touch "$out/backend.stop"
    wait "$fixture"
    unset fixture
    test ! -e "$GC_BACKEND_SOCKET"
done
if [[ "$journey" == performanceUpgrade ]]; then
    echo "Verified upgrade and rollback in $out/{small,large}.log"
    exit 0
elif [[ "$journey" == dashboardStability ]]; then
    echo "Verified dashboard layout stability in $out/small.log"
    exit 0
elif [[ "$journey" == receiptTiming ]]; then
    test -s "$out/large/timings.jsonl"
    echo "Verified receipt timings in $out/large/timings.jsonl"
    exit 0
elif [[ "$journey" == dashboardLayout ]]; then
    echo "Verified dashboard layouts in $out/small.log"
    exit 0
elif [[ "$journey" == dashboardRequests ]]; then
    echo "Verified dashboard requests in $out/small.log"
    exit 0
elif [[ "$journey" == dashboardShortcuts ]]; then
    echo "Verified dashboard shortcuts in $out/small.log"
    exit 0
elif [[ "$journey" == dashboardForecast ]]; then
    echo "Verified dashboard forecast in $out/{small,large}.log"
    exit 0
elif [[ "$journey" == maintenanceIntervals ]]; then
    echo "Verified maintenance intervals in $out/small.log"
    exit 0
elif [[ "$journey" == maintenanceTemplates ]]; then
    echo "Verified maintenance templates in $out/small.log"
    exit 0
elif [[ "$journey" == maintenancePreview ]]; then
    echo "Verified maintenance reminder previews in $out/small.log"
    exit 0
elif [[ "$journey" == maintenanceReminders ]]; then
    echo "Verified maintenance reminder scheduling in $out/small.log"
    exit 0
elif [[ "$journey" == checklistInspections ]]; then
    echo "Verified vehicle inspection results in $out/small.log"
    exit 0
elif [[ "$journey" == inspectionTasks ]]; then
    if [[ "${F04_WORKSHOP_ONLY:-0}" == 1 ]]; then
        echo "Verified workshop follow-up in $out/small.log"
    elif [[ "${F04_TASK_OPTIONS_ONLY:-0}" == 1 ]]; then
        echo "Verified task estimates and reminders in $out/small.log"
    else
        echo "Verified inspection tasks in $out/small.log"
    fi
    exit 0
fi
node frontend/browser-tests/performanceSummary.mjs "$out"
test -s "$out/summary.md"
echo "Verified summary in $out/summary.md"
