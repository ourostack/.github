#!/usr/bin/env bash
# A stub gh for ouro-pr's tests: test/run.sh puts it first on PATH. It logs every call to $STUB_DIR/log and answers only
# what the script reads: the repository, the state and comments of issue 7 (from $STUB_DIR/state and $STUB_DIR/events,
# where events are the "kind|session|login|epoch|created_at|url" lines that gh's own jq prints), the open PRs that reference
# it (from $STUB_DIR/pushes, the same form), and no open PR for the branch. A claim it is asked to post joins the events,
# unless a $STUB_DIR/after-comment file says what they are then. A $STUB_DIR/fail file makes every read fail.
# A $STUB_DIR/checks-fail file makes the PR's checks fail. Anything else succeeds silently.
echo "$*" >>"$STUB_DIR/log"
# A $STUB_DIR/refuse file holds a pattern: calls that match it are refused, as GitHub does when an allowance runs out.
if [ -f "$STUB_DIR/refuse" ] && [[ "$*" =~ $(cat "$STUB_DIR/refuse") ]]; then echo "API rate limit already exceeded" >&2; exit 1; fi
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
  "api repos/ourostack/example --jq .full_name") echo "ourostack/example" ;;
  # A $STUB_DIR/allowance file says how many of 15,000 calls are left, back to full at 12:58 UTC.
  "api -i repos/ourostack/.github")
    [ ! -f "$STUB_DIR/allowance" ] || printf 'HTTP/2.0 200 OK\r\nX-Ratelimit-Limit: 15000\r\nX-Ratelimit-Remaining: %s\r\nX-Ratelimit-Reset: 1767272280\r\n\r\n{}\n' "$(cat "$STUB_DIR/allowance")" ;;
  "api user "*) echo alice ;;
  "api --method GET repos/ourostack/example/activity "*) cat "$STUB_DIR/pushed-at" ;;
  "api --method POST repos/ourostack/example/issues/"*"/comments "*"<!-- ouro-claim: "*)
    if [ -f "$STUB_DIR/after-comment" ]; then cat "$STUB_DIR/after-comment" >"$STUB_DIR/events"
    else
      all=$*; by=${all##*<!-- ouro-claim: }; from=${all##* from }; kind=claim
      case "$all" in *"Taken over by "*) kind=takeover ;; esac
      echo "$kind|${by%% *}|${from%%:*}|$OURO_PR_NOW|now|https://example.test/new" >>"$STUB_DIR/events"
    fi ;;
  "api --method POST repos/ourostack/example/issues/"*"/assignees "*) [ -f "$STUB_DIR/ignore-assignee" ] || echo "bob,alice" ;;
  "api --method POST "*) ;;
  "api --paginate repos/ourostack/example/pulls?"*)
    [ ! -f "$STUB_DIR/fail" ] || exit 1
    cat "$STUB_DIR/pushes" ;;
  "api "*"repos/ourostack/example/issues/"*)
    [ ! -f "$STUB_DIR/fail" ] || exit 1
    case "$*" in
      *"/comments"*) cat "$STUB_DIR/events" ;;
      *assignees*) echo "$(cat "$STUB_DIR/state")|$(cat "$STUB_DIR/assignees" 2>/dev/null)" ;;
      *) cat "$STUB_DIR/state" ;;
    esac ;;
  "pr list "*)
    [ ! -f "$STUB_DIR/fail" ] || exit 1
    echo "[]" ;;
  "pr view "*)
    if [ -f "$STUB_DIR/fork" ] && [ "$3" = reversed ]; then
      echo '{"number":8,"state":"OPEN","url":"https://github.com/ourostack/example/pull/8","baseRefName":"main"}' | jq -r "${@: -1}"
      exit
    fi
    [ -f "$STUB_DIR/pr" ] || exit 1
    jq -r "${@: -1}" "$STUB_DIR/pr" || exit 1 ;;
  "api --paginate repos/ourostack/example/compare/base1...head1?per_page=100 "*)
    [ ! -f "$STUB_DIR/commits-fail" ] || exit 1
    [ -f "$STUB_DIR/commits" ] || exit 0
    jq -r "${@: -1}" "$STUB_DIR/commits" ;;
  "api graphql "*)
    [ -f "$STUB_DIR/queue" ] || exit 0
    jq -r "${@: -1}" "$STUB_DIR/queue" ;;
  "api repos/ourostack/example/rules/branches/"*)
    # Like gh, which prints GitHub's error even with --jq.
    if [ -f "$STUB_DIR/rules-fail" ]; then printf '{\n  "message": "API rate limit exceeded",\n  "status": "403"\n}\n'; exit 1; fi
    [ -f "$STUB_DIR/rules" ] || exit 0
    jq -r "${@: -1}" "$STUB_DIR/rules" ;;
  "api repos/ourostack/example --jq "*) echo "--squash" ;;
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
