#!/usr/bin/env bash
# A stub gh for ouro-pr's tests: test/run.sh puts it first on PATH. It logs every call to $STUB_DIR/log and answers only
# what the script reads: the repository, the state and comments of issue 7 (from $STUB_DIR/state and $STUB_DIR/events,
# where events are the "kind|session|login|epoch|created_at|url" lines that gh's own jq prints), the open PRs that reference
# it (from $STUB_DIR/pushes, the same form), and no open PR for the branch. A claim it is asked to post joins the events,
# unless a $STUB_DIR/after-comment file says what they are then. A $STUB_DIR/fail file makes every read fail.
# A $STUB_DIR/checks-fail file makes the PR's checks fail. Anything else succeeds silently.
echo "$*" >>"$STUB_DIR/log"
case "$*" in
  "repo view "*"nameWithOwner,defaultBranchRef"*)
    if [ -f "$STUB_DIR/fork" ]; then
      case "$3" in
        --json) cat "$STUB_DIR/fork" ;;
        ourostack/example|contributor/example) echo "$3 main" ;;
        *) echo "contributor/example main true" ;;
      esac
    else echo "ourostack/example main"; fi ;;
  "repo view "*"nameWithOwner"*) echo "ourostack/example" ;;
  "api "*"repos/ourostack/example/commits/"*) cat "$STUB_DIR/commit-date" ;;
  "api "*"repos/ourostack/example/issues/"*)
    [ ! -f "$STUB_DIR/fail" ] || exit 1
    case "$*" in
      *"/comments"*) cat "$STUB_DIR/events" ;;
      *) cat "$STUB_DIR/state" ;;
    esac ;;
  "pr list "*)
    [ ! -f "$STUB_DIR/fail" ] || exit 1
    case "$*" in
      *headRefOid*) cat "$STUB_DIR/pushes" ;;
      *) echo "[]" ;;
    esac ;;
  "pr view "*)
    if [ -f "$STUB_DIR/fork" ] && [ "$3" = reversed ]; then
      echo '{"number":8,"state":"OPEN","url":"https://github.com/ourostack/example/pull/8","baseRefName":"main"}' | jq -r "${@: -1}"
      exit
    fi
    [ -f "$STUB_DIR/pr" ] || exit 1
    jq -r "${@: -1}" "$STUB_DIR/pr" || exit 1 ;;
  "api graphql "*)
    [ -f "$STUB_DIR/queue" ] || exit 0
    jq -r "${@: -1}" "$STUB_DIR/queue" ;;
  "api repos/ourostack/example/rules/branches/"*)
    [ ! -f "$STUB_DIR/rules-fail" ] || exit 1
    [ -f "$STUB_DIR/rules" ] || exit 0
    jq -r "${@: -1}" "$STUB_DIR/rules" ;;
  "api repos/ourostack/example --jq "*) echo "--squash" ;;
  "issue comment "*"<!-- ouro-claim: "*)
    if [ -f "$STUB_DIR/after-comment" ]; then cat "$STUB_DIR/after-comment" >"$STUB_DIR/events"
    else
      all=$*; by=${all##*<!-- ouro-claim: }; from=${all##* from }; kind=claim
      case "$all" in *"Taken over by "*) kind=takeover ;; esac
      echo "$kind|${by%% *}|${from%%:*}|$OURO_PR_NOW|now|https://example.test/new" >>"$STUB_DIR/events"
    fi ;;
  "pr merge --auto "*)
    left=$(cat "$STUB_DIR/merge-fails" 2>/dev/null || echo 0)
    if [ "$left" -gt 0 ]; then echo $((left - 1)) >"$STUB_DIR/merge-fails"; echo "HTTP 502" >&2; exit 1; fi ;;
  "pr checks "*)
    if [ -f "$STUB_DIR/pr-after-checks" ]; then cp "$STUB_DIR/pr-after-checks" "$STUB_DIR/pr"; fi
    if [ -f "$STUB_DIR/no-checks" ]; then echo "no checks reported on the 'feature' branch" >&2; exit 1; fi
    [ ! -f "$STUB_DIR/checks-fail" ] || exit 1 ;;
  "pr create "*)
    while [ $# -gt 1 ]; do [ "$1" != --body-file ] || cp "$2" "$STUB_DIR/created-body"; shift; done
    echo "https://github.com/ourostack/example/pull/9" ;;
esac
exit 0
