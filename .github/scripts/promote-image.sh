#!/usr/bin/env bash
# Points `latest`, `X` and `X.Y` at an image already published as X.Y.Z.
# Usage: promote-image.sh X.Y.Z image [image...]
#
# An alias moves only when X.Y.Z is the highest stable git tag it covers, so
# re-running an old release or patching an older line never moves it back.
set -euo pipefail

version="$1"
shift
[[ "$version" =~ ^([0-9]+)\.([0-9]+)\.[0-9]+$ ]] || { echo "Not a stable version: $version" >&2; exit 1; }
major="${BASH_REMATCH[1]}"
minor="$major.${BASH_REMATCH[2]}"
stable="$(git tag -l 'v*' | sed -nE 's/^v([0-9]+\.[0-9]+\.[0-9]+)$/\1/p' | sort -V)"

# Highest stable version starting with the given prefix.
highest() { awk -v prefix="$1" 'index($0, prefix) == 1 { v = $0 } END { print v }' <<<"$stable"; }

aliases=()
[[ "$(highest "$minor.")" == "$version" ]] && aliases+=("$minor")
[[ "$(highest "$major.")" == "$version" ]] && aliases+=("$major")
[[ "$(highest "")" == "$version" ]] && aliases+=(latest)
if [[ ${#aliases[@]} -eq 0 ]]; then
  echo "A newer version exists, no tag moves."
  exit 0
fi

# Check every image first: never move one and then miss the other.
for image in "$@"; do docker buildx imagetools inspect "$image:$version" >/dev/null; done
for image in "$@"; do
  echo "$image:$version -> ${aliases[*]}"
  docker buildx imagetools create "${aliases[@]/#/--tag=$image:}" "$image:$version"
done
