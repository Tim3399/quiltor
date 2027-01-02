#!/usr/bin/env bash
# Push the commit with the new baseline pictures (HEAD) to its branch, also when the branch has
# moved since the pictures were made (T-543).
#
# Usage: push-baselines.sh <branch> <workflow file with the push paths>
#
# A push that changes nothing the pictures are made from starts no run of its own, so a refused
# push has no later run to rely on. The pictures then go on top of the new head, at most three
# tries, never with force. Where the new head did change an input, its own run makes the
# pictures, and this one stops without a push.
set -euo pipefail

branch=$1 workflow=$2
snapshots=tests/e2e/visual-baseline.spec.ts-snapshots
pictures=$(git rev-parse HEAD)
made_from=$(git rev-parse HEAD^)
message=$(git log -1 --format=%B "$pictures")

# The push paths of the workflow are the inputs. The pictures themselves are left out: this
# workflow's own commits for the other systems change them, and those start no run.
inputs=()
while IFS= read -r pattern; do
  [ "$pattern" = "$snapshots/**" ] || inputs+=(":(glob)$pattern")
done < <(sed -n '/^    paths:$/,/^  [a-z]/s/^      - "\(.*\)"$/\1/p' "$workflow")
[ "${#inputs[@]}" -gt 0 ] || { echo "::error::$workflow names no push paths."; exit 1; }

index=$(mktemp -d)
trap 'rm -rf "$index"' EXIT

# Put the pictures on top of $1 without touching the working tree, and print the commit; prints
# $1 itself when it holds them all.
on_top_of() {
  set -e # a command substitution starts without it
  local head=$1 picture mine theirs tree
  export GIT_INDEX_FILE="$index/index"
  git read-tree "$head"
  while IFS= read -r picture; do
    mine=$(git rev-parse "$pictures:$picture")
    theirs=$(git rev-parse --quiet --verify "$head:$picture") || theirs=$mine
    if [ "$theirs" != "$mine" ]; then
      echo "::error::$branch has another $picture by now. Dispatch this workflow for the branch." >&2
      return 1
    fi
    git update-index --add --cacheinfo "100644,$mine,$picture"
  done < <(git -c core.quotePath=false diff --name-only "$made_from" "$pictures")
  tree=$(git write-tree)
  if [ "$tree" = "$(git rev-parse "$head^{tree}")" ]; then
    echo "$head"
  else
    git commit-tree "$tree" -p "$head" -m "$message"
  fi
}

commit=$pictures
head=$made_from
for try in 1 2 3; do
  if git push origin "$commit:refs/heads/$branch"; then
    exit 0
  fi
  before=$head
  git fetch --quiet --no-tags origin "+refs/heads/$branch:refs/remotes/origin/$branch"
  head=$(git rev-parse "refs/remotes/origin/$branch")
  if [ "$head" = "$before" ]; then
    echo "::error::The push was refused although $branch has not moved."
    exit 1
  fi
  if ! git merge-base --is-ancestor "$made_from" "$head"; then
    echo "::error::$branch was rewritten during the run. Dispatch this workflow for the branch."
    exit 1
  fi
  if ! git diff --quiet "$made_from" "$head" -- "${inputs[@]}"; then
    echo "::notice::$branch changed what the pictures are made from; the run of that push makes them. If the push only moved the branch to commits pushed before, it has no run: dispatch this workflow for the branch."
    exit 0
  fi
  commit=$(on_top_of "$head")
  if [ "$commit" = "$head" ]; then
    echo "$branch already has these pictures."
    exit 0
  fi
  echo "$branch moved during the run (try $try): the pictures go on top of $head."
done
echo "::error::$branch moved three times during the push. Dispatch this workflow for the branch."
exit 1
