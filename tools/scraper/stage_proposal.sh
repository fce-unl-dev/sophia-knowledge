#!/usr/bin/env bash
set -euo pipefail
branch=$1 title=$2 body=$3 label=$4
[[ "$GITHUB_REPOSITORY" == fce-unl-dev/sophia-knowledge && "$GITHUB_REF" == refs/heads/main ]] || exit 1
[[ "$branch" =~ ^kb-sync/[a-z0-9-]{1,100}$ || "$branch" =~ ^kb-reviewed/[0-9]+$ ]] || exit 1
[[ "$label" == auto-update || "$label" == needs-review ]] || exit 1
[[ "$(git branch --show-current)" == "$branch" && "$(git rev-parse HEAD^)" == "$GITHUB_SHA" ]] || exit 1
[[ -s "$body" ]] || exit 1
# Keep pending reviews intact. Even a GITHUB_TOKEN update to an existing
# PR can leave its replacement SHA without an automatic Validate KB run.
open=$(gh api --paginate "repos/$GITHUB_REPOSITORY/pulls?state=open&per_page=100" \
  --jq '.[] | select(.head.repo.full_name == .base.repo.full_name) | .head.ref')
if grep -Eq "^$branch(--run-[0-9]+-[0-9]+)?$" <<< "$open"; then
  echo "::warning::Resolve the existing proposal for $branch and rerun. Review and CI preserved."
  exit 0
fi
# Never replace retained branches (including unmerged historical proposals).
remote=$(git ls-remote origin "refs/heads/$branch")
if [[ -n "$remote" ]]; then
  [[ "$GITHUB_RUN_ID" =~ ^[0-9]+$ && "$GITHUB_RUN_ATTEMPT" =~ ^[0-9]+$ ]] || exit 1
  branch="$branch--run-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
fi

# GITHUB_TOKEN merges cannot trigger Mark as Reviewed.
if [[ "$label" == auto-update ]]; then
  git diff --name-only --diff-filter=AMR -z HEAD^ HEAD -- '*.md' > "$RUNNER_TEMP/changed-md"
  while IFS= read -r -d '' file; do
    if grep -qF '**Última revisión humana**: PENDIENTE' -- "$file"; then
      label=needs-review
      title="KB sync: $branch — requiere revisión humana"
      printf '\nRevisión humana obligatoria: hay una ficha pendiente.\n' >> "$body"
      break
    fi
  done < "$RUNNER_TEMP/changed-md"
fi
payload=$(jq -cn --arg branch "$branch" --arg sha "$(git rev-parse HEAD)" \
  --arg title "$title" --arg label "$label" --rawfile summary "$body" \
  'if ($summary|length) > 65000 then error("PR body too large") else {branch:$branch,sha:$sha,title:$title,label:$label,summary:$summary} end')
git push --force-with-lease="refs/heads/$branch:" origin "HEAD:refs/heads/$branch"
echo "staged_branch=$branch" >> "$GITHUB_OUTPUT"
echo "proposal=$payload" >> "$GITHUB_OUTPUT"
