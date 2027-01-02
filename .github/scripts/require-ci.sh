#!/usr/bin/env bash
# Succeeds only when the latest CI run for the given commit has succeeded.
#
#   require-ci.sh <commit>
#
# A push starts CI and the publish together, so a run that is still going is waited for
# (CI_WAIT_SECONDS). A commit with no CI run at all after CI_MISSING_RUN_GRACE_SECONDS will not
# get one by waiting: a tag on a commit that never reached main, for example.
set -euo pipefail

sha="${1:?usage: require-ci.sh <commit>}"
poll_seconds="${CI_POLL_SECONDS:-60}"
deadline=$((SECONDS + CI_WAIT_SECONDS))
missing_deadline=$((SECONDS + CI_MISSING_RUN_GRACE_SECONDS))

while :; do
    result=$(gh run list --repo "$GITHUB_REPOSITORY" --workflow CI --commit "$sha" --limit 1 \
               --json status,conclusion --jq '.[0] | "\(.status) \(.conclusion)"')
    case "$result" in
        "completed success") echo "CI succeeded for $sha"; exit 0 ;;
        "completed "*)       echo "CI finished with: $result. Nothing is published for $sha."; exit 1 ;;
        ""|"null null")
            if [ "$SECONDS" -ge "$missing_deadline" ]; then
                echo "There is no CI run for $sha. Run the CI workflow on that commit, then run this again."
                exit 1
            fi
            echo "No CI run for $sha yet" ;;
        *)  echo "CI is $result" ;;
    esac
    [ "$SECONDS" -lt "$deadline" ] || { echo "Timed out waiting for CI on $sha"; exit 1; }
    sleep "$poll_seconds"
done
