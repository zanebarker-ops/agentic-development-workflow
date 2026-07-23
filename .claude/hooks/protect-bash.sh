#!/usr/bin/env bash
# Deterministic defense-in-depth for worker sessions (design §13.6).
# PreToolUse hook for Bash: blocks pushes/commits to protected branches and
# .env access, even though CI re-checks everything. Exit 2 = block the call.
set -euo pipefail

INPUT=$(cat)
CMD=$(jq -r '.tool_input.command // empty' <<<"$INPUT")
[ -n "$CMD" ] || exit 0

# Block any push that targets main (explicitly or via HEAD while on main).
if grep -Eq 'git[[:space:]]+push' <<<"$CMD"; then
  # Block only when `main` is the push REF (a bare `main`, or the dest of a
  # `src:main` refspec) INSIDE the git-push segment — matched up to the next
  # command separator so it does not trip on `main` mentioned later in a chained
  # command, e.g. `git push origin feat/x && gh pr create --base main`.
  if grep -Eq 'git[[:space:]]+push[^;&|]*[[:space:]:]main([[:space:]]|[;&|]|$)' <<<"$CMD"; then
    echo "BLOCKED by .claude/hooks/protect-bash.sh: direct pushes to main are forbidden; use an agent/issue-N branch and a PR." >&2
    exit 2
  fi
  if [ "$(git rev-parse --abbrev-ref HEAD 2>/dev/null || true)" = "main" ]; then
    echo "BLOCKED by .claude/hooks/protect-bash.sh: refusing to push while on main." >&2
    exit 2
  fi
fi

# Block commits made while on main.
if grep -Eq 'git[[:space:]]+commit' <<<"$CMD"; then
  if [ "$(git rev-parse --abbrev-ref HEAD 2>/dev/null || true)" = "main" ]; then
    echo "BLOCKED by .claude/hooks/protect-bash.sh: refusing to commit on main; create an agent/issue-N branch." >&2
    exit 2
  fi
fi

# Block shell-level .env file access (the permissions deny-list covers
# Read/Write tools). Scoped to file-access verbs and redirections so that
# merely mentioning ".env" in e.g. a commit message does not trip it.
ENV_PATH='(^|[[:space:]/=])\.env(\.[A-Za-z0-9_-]+)?([[:space:]"'"'"']|$)'
if grep -Eq "$ENV_PATH" <<<"$CMD"; then
  if grep -Eq '(^|[|;&[:space:]])(cat|cp|mv|rm|ln|source|less|more|head|tail|tee|sed|awk|grep|curl|wget|od|xxd|base64|install|touch|chmod|vim?|nano)[[:space:]]' <<<"$CMD" \
     || grep -Eq '>>?[[:space:]]*\.env' <<<"$CMD" \
     || grep -Eq '(^|[[:space:]])\.[[:space:]]+[^[:space:]]*\.env' <<<"$CMD"; then
    echo "BLOCKED by .claude/hooks/protect-bash.sh: .env files are off-limits to agent sessions." >&2
    exit 2
  fi
fi

exit 0
