#!/usr/bin/env bash
# Which commit a "Publish image" run builds, and which release is the newest stable one.
#
#   publish-target.sh target         prints tag=<release tag or empty>, sha=<commit> and
#                                    newest=<true when the tag is the newest stable release>, for $GITHUB_OUTPUT
#   publish-target.sh newest-stable  prints the newest stable release tag (empty when there is none)
#
# A push or a manual run builds the commit it was started on; the weekly run builds the newest
# stable release. A stable release is vMAJOR.MINOR.PATCH with nothing after it.
set -euo pipefail

STABLE_TAG='^v[0-9]+\.[0-9]+\.[0-9]+$'
REMOTE="${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}"

newest_stable_tag() {
    git ls-remote --tags --refs "$REMOTE" 'v*' | sed 's|.*refs/tags/||' \
        | { grep -E "$STABLE_TAG" || true; } | sort -V | tail -n 1
}

# An annotated tag lists its own object first and the commit it names second.
tag_commit() {
    git ls-remote "$REMOTE" "refs/tags/$1" "refs/tags/$1^{}" | tail -n 1 | cut -f 1
}

target() {
    local tag="" sha="$GITHUB_SHA" newest
    newest="$(newest_stable_tag)"
    if [[ "$GITHUB_EVENT_NAME" == schedule ]]; then
        tag="$newest"
        [[ -n "$tag" ]] || { echo "There is no stable release to rebuild." >&2; exit 1; }
        sha="$(tag_commit "$tag")"
        [[ -n "$sha" ]] || { echo "Could not find the commit of $tag." >&2; exit 1; }
    elif [[ "$GITHUB_REF_TYPE" == tag && "$GITHUB_REF_NAME" == v* ]]; then
        tag="$GITHUB_REF_NAME"
    fi
    echo "tag=$tag"
    echo "sha=$sha"
    if [[ -n "$tag" && "$tag" == "$newest" ]]; then echo "newest=true"; else echo "newest=false"; fi
}

case "${1:-}" in
    target)        target ;;
    newest-stable) newest_stable_tag ;;
    *)             echo "usage: $0 target|newest-stable" >&2; exit 2 ;;
esac
