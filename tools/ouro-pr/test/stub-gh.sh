#!/usr/bin/env bash
# A stub gh for ouro-pr's tests: test/run.sh puts it first on PATH. It logs every call to $STUB_DIR/log and answers only
# what the script reads: the repository, the state and comments of issue 7 (from $STUB_DIR/state and $STUB_DIR/events,
# where events are the "kind|session|login|epoch|created_at|url" lines that gh's own jq prints), the open PRs that reference
# it (from $STUB_DIR/pushes, the same form), and no open PR for the branch. A claim it is asked to post joins the events,
# unless a $STUB_DIR/after-comment file says what they are then; its link ends in #issuecomment-2. An after-unassign file says
# what they are after an unassignment. A comment it is asked to delete leaves them. The
# one it was last asked to post, in $STUB_DIR/posted, is read with the script's own jq, and as edited while there is a $STUB_DIR/edited file. A $STUB_DIR/fail file makes every read fail.
# watch.sh is answered too: the PR's one check has passed, has failed with a $STUB_DIR/checks-fail file, and isn't there with a
# $STUB_DIR/no-checks file. Anything else succeeds silently.
echo "$*" >>"$STUB_DIR/log"
# Like gh, which answers --jq on one line for each result and with an object's keys sorted, by tojson too.
gh_jq() { # gh_jq <filter> [file]
  jq -rcS 'def tojson: walk(if type == "object" then to_entries | sort_by(.key) | from_entries else . end) | @json; '"$@"
}
# A $STUB_DIR/clock file holds the time, for a test in which it moves.
[ ! -f "$STUB_DIR/clock" ] || export OURO_PR_NOW="$(cat "$STUB_DIR/clock")"
# A $STUB_DIR/refuse file holds a pattern: calls that match it are refused, as GitHub does when an allowance runs out, or with
# what a $STUB_DIR/refuse-says file says.
if [ -f "$STUB_DIR/refuse" ] && [[ "$*" =~ $(cat "$STUB_DIR/refuse") ]]; then cat "$STUB_DIR/refuse-says" >&2 2>/dev/null || echo "API rate limit already exceeded" >&2; exit 1; fi
# With a $STUB_DIR/repeats file the session has looked at issue 7 twice, and a gh that counts such looks refuses the next one.
if [ -f "$STUB_DIR/repeats" ] && [ "${2:-}" = repos/ourostack/example/issues/7 ] && [ "${MS_DESK_GH_REPEAT_WINDOW:-600}" != 0 ]; then echo "already asked twice" >&2; exit 3; fi
# A $STUB_DIR/stall file holds part of a call that isn't answered for a minute.
if [ -f "$STUB_DIR/stall" ] && [[ "$*" == *"$(cat "$STUB_DIR/stall")"* ]]; then sleep 60; exit 1; fi
# A "thing-issue-12" or "thing-run-77" file has what GitHub says of what a claim waits for.
if [[ "$*" =~ ^api\ repos/ourostack/example/(issues|actions/runs)/([0-9]+)\ --jq\ if\ [.]stat(e|us)\ ==\ .*(closed_at|updated_at) ]]; then
  kind=issue; [ "${BASH_REMATCH[1]}" = issues ] || kind=run
  [ -f "$STUB_DIR/thing-$kind-${BASH_REMATCH[2]}" ] || exit 1
  gh_jq "${@: -1}" <"$STUB_DIR/thing-$kind-${BASH_REMATCH[2]}"; exit
fi
# With a $STUB_DIR/comments file, issue 7's comments are kept there as GitHub returns them, and the script's own jq reads them. A
# "lost-comment" file makes the answer to a new comment fail.
# An "on-list" file is run before each list of them, and can set list to an older one.
# An "after-read" or "before-post" file has all the comments as another run left them once they've been read or just before a post. An
# "on-post" file is run once, just before a post is taken.
if [ -f "$STUB_DIR/comments" ]; then
  at=$(jq -nr '(env.OURO_PR_NOW | tonumber) | todateiso8601')
  save() { jq "$@" "$STUB_DIR/comments" >"$STUB_DIR/comments-new" && mv "$STUB_DIR/comments-new" "$STUB_DIR/comments"; }
  case "$*" in
    "api repos/ourostack/example/issues/7/comments?"*"&page="*)
      echo "asked within ${MS_DESK_GH_CACHE_TTL:-60}s" >>"$STUB_DIR/fresh"
      page=${2##*=}
      if [ "$page" = "$(cat "$STUB_DIR/broken-page" 2>/dev/null)" ]; then exit; fi
      if [ "$page" != 1 ]; then jq --argjson page "$page" '.[($page - 1) * 100:$page * 100]' "$STUB_DIR/comments" | gh_jq "${@: -1}"; exit; fi
      list=$STUB_DIR/comments
      # shellcheck disable=SC1091 # a test writes it
      [ ! -f "$STUB_DIR/on-list" ] || . "$STUB_DIR/on-list"
      jq '.[:100] | map(.node_id //= "C_\(.html_url | split("-") | last)")' "$list" | gh_jq "${@: -1}"
      if [ -f "$STUB_DIR/after-read" ]; then mv "$STUB_DIR/after-read" "$STUB_DIR/comments"; fi
      exit ;;
    "api repos/ourostack/example/issues/comments/"*)
      jq -e --arg id "${2##*/}" 'any(.[]; .html_url | endswith("-" + $id))' "$STUB_DIR/comments" >/dev/null || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }
      jq --arg id "${2##*/}" '.[] | select(.html_url | endswith("-" + $id)) | .node_id //= "C_\($id)"' "$STUB_DIR/comments" | gh_jq "${@: -1}"; exit ;;
    "api graphql -f query=query{nodes(ids:"*linkEdits*) # the same, for several
      jq --arg query "$4" '{data: {nodes: [.[] | "C_\(.html_url | split("-") | last)" as $id | select($query | contains("\"\($id)\"")) | {id: $id, body, createdAt: .created_at, updatedAt: .updated_at, authorAssociation: .author_association,
        author: {login: .user.login}, linkEdits: {totalCount: (.edits // [] | length), nodes: (.edits // [])}}]}}' "$STUB_DIR/comments" | gh_jq "${@: -1}"; exit ;;
    "api graphql -f id=C_"*claimEdits*) # every text a comment has had
      jq --arg id "${4#id=C_}" '{data: {node: (.[] | select(.html_url | endswith("-" + $id)) | {body, createdAt: .created_at, updatedAt: .updated_at, authorAssociation: .author_association,
        author: {login: .user.login}, claimEdits: {totalCount: (.edits // [] | length), nodes: (.edits // [])}})}}' "$STUB_DIR/comments" | gh_jq "${@: -1}"; exit ;;
    "api --method PATCH repos/ourostack/example/issues/comments/"*)
      save --arg id "${4##*/}" --arg at "$at" --arg body "${*: -1}" 'map(if .html_url | endswith("-" + $id) then .edits = ((.edits // [{diff: .body, editedAt: .created_at}]) + [{diff: ($body | ltrimstr("body=")), editedAt: $at}]) | .body = .edits[-1].diff | .updated_at = $at else . end)'
      [ "$5" = --jq ] || exit 0
      jq --arg id "${4##*/}" '.[] | select(.html_url | endswith("-" + $id))' "$STUB_DIR/comments" | gh_jq "$6"; exit ;;
    "api --method POST repos/ourostack/example/issues/7/comments "*)
      if [ -f "$STUB_DIR/before-post" ]; then mv "$STUB_DIR/before-post" "$STUB_DIR/comments"; fi
      # shellcheck disable=SC1091 # a test writes it
      if [ -f "$STUB_DIR/on-post" ]; then mv "$STUB_DIR/on-post" "$STUB_DIR/on-post-now"; . "$STUB_DIR/on-post-now"; fi
      # Like GitHub, it never gives a deleted comment's number again.
      deleted=$(cat "$STUB_DIR/deleted" 2>/dev/null || echo 0)
      save --argjson deleted "$deleted" --arg at "$at" --arg body "${*: -1}" '. + [{body: ($body | ltrimstr("body=")), created_at: $at, updated_at: $at, html_url: "https://example.test/7#issuecomment-\(length + $deleted + 1)", author_association: "MEMBER", user: {login: "alice"}}]'
      if [ -f "$STUB_DIR/lost-comment" ]; then echo "HTTP 502" >&2; exit 1; fi
      echo "https://example.test/7#issuecomment-$(($(jq length "$STUB_DIR/comments") + deleted))"; exit ;;
    "api --method GET repos/ourostack/example/issues/7/comments "*) gh_jq "${@: -1}" "$STUB_DIR/comments"; exit ;;
    "api --method DELETE repos/ourostack/example/issues/comments/"*)
      echo $(($(cat "$STUB_DIR/deleted" 2>/dev/null || echo 0) + 1)) >"$STUB_DIR/deleted"
      save --arg id "${4##*/}" 'map(select(.html_url | endswith("-" + $id) | not))'; exit ;;
  esac
fi
# With a $STUB_DIR/github.git repository, the claims kept in issue 7's ref are read from it, as GitHub returns its commits.
if [ -d "$STUB_DIR/github.git" ]; then
  case "$*" in
    "api repos/ourostack/example/commits/"*" --jq .commit.message") sha=${2##*/}; git --git-dir="$STUB_DIR/github.git" log -1 --format=%B "$sha"; exit ;;
    "api repos/ourostack/example/git/ref/ouro-claims/7 --jq .object.sha")
      if [ -f "$STUB_DIR/empty-repository" ]; then echo '{"message":"Git Repository is empty."}'; echo "gh: Git Repository is empty. (HTTP 409)" >&2; exit 1; fi
      # An old-ref file stands for a read that came before what is there now: the commit it names, or none when it's empty.
      tip=refs/ouro-claims/7
      if [ -f "$STUB_DIR/old-ref" ]; then tip=$(cat "$STUB_DIR/old-ref"); rm "$STUB_DIR/old-ref"; fi
      git --git-dir="$STUB_DIR/github.git" rev-parse -q --verify "${tip:-refs/none}" || { echo '{"message":"Not Found"}'; echo "gh: Not Found (HTTP 404)" >&2; exit 1; }
      exit ;;
    "api --paginate repos/ourostack/example/commits?sha="*"&per_page=100 --jq "*)
      from=${3#*sha=} from=${from%%&*}
      github() { git --git-dir="$STUB_DIR/github.git" "$@"; }
      if [ -f "$STUB_DIR/empty-repository" ]; then echo '{"message":"Git Repository is empty."}'; echo "gh: Git Repository is empty. (HTTP 409)" >&2; exit 1; fi
      github rev-parse -q --verify refs/ouro-claims/7 >/dev/null || { echo '{"message":"Not Found"}'; echo "gh: Not Found (HTTP 404)" >&2; exit 1; }
      # An old-tip file makes the ref's next list end at the commit it names, or have none when it's empty, and all of them with an old-stays file.
      # A list from a commit is never old.
      tip=$from
      if [ -f "$STUB_DIR/old-tip" ] && [ "$from" = refs/ouro-claims/7 ]; then tip=$(cat "$STUB_DIR/old-tip"); [ -f "$STUB_DIR/old-stays" ] || rm "$STUB_DIR/old-tip"; fi
      [ -n "$tip" ] || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }
      # A $STUB_DIR/page-2 file holds how the second page of 100 fails, and an empty-repository file makes the first one fail.
      pages=$(github log --format='%H%x1f%ct%x1f%an%x1f%B%x1e' "$tip" | jq -Rs 'split("\u001e\n")[:-1] | map(split("\u001f") | {sha: .[0], commit: {message: (.[3] | rtrimstr("\n")), committer: {date: (.[1] | tonumber | todateiso8601)}, author: {name: .[2]}}, author: (if .[2] == "nobody" then null else {login: .[2]} end)})')
      if [ -f "$STUB_DIR/page-2" ]; then
        jq '.[:100]' <<<"$pages" | gh_jq "${@: -1}"; echo '{"message":"No"}'; echo "gh: No ($(cat "$STUB_DIR/page-2"))" >&2; exit 1
      fi
      gh_jq "${@: -1}" <<<"$pages"; exit ;;
  esac
fi
# A comment of the pull request in $STUB_DIR/pr is edited, read with its history and deleted there, whoever wrote it, as GitHub lets
# anybody with write access. We are alice. "while-stopping", "before-look", "before-edit" and "after-edit" files hold the text bob gives comment 101 at
# that moment, once. With a "lost-answer" file an edit's answer fails, and an "after-edit-refuse" file is what's refused from then on.
if [ -f "$STUB_DIR/pr" ]; then
  save_pr() { jq "$@" "$STUB_DIR/pr" >"$STUB_DIR/pr-new" && mv "$STUB_DIR/pr-new" "$STUB_DIR/pr"; }
  edited() { save_pr --arg id "$1" --arg by "$2" --arg body "$3" '.comments |= map(if .id == "IC_" + $id then .edits = [{diff: $body, editor: {login: $by}}] + (.edits // [{diff: .body, editor: .author}]) | .body = $body else . end)'; }
  bob_at() { [ ! -f "$STUB_DIR/$1" ] || { edited 101 bob "$(cat "$STUB_DIR/$1")"; rm "$STUB_DIR/$1"; }; }
  case "$*" in
    "api graphql -f id=IC_"*userContentEdits*)
      bob_at before-look; id=${4#id=}
      jq --arg id "$id" '{data: {viewer: {login: "alice"}, node: (.comments[] | select(.id == $id) | {databaseId: (.id[3:] | tonumber), body, viewerDidAuthor: (.author.login == "alice"), userContentEdits: {nodes: (.edits // [])}})}}' "$STUB_DIR/pr" | gh_jq "${@: -1}"; exit ;;
    "api graphql "*isInMergeQueue*) bob_at while-stopping ;;
    "api --method PATCH repos/ourostack/example/issues/comments/1"[0-9][0-9]" "*)
      id=${4##*/}; body=${*: -1}; bob_at before-edit; edited "$id" alice "${body#body=}"; bob_at after-edit
      [ ! -f "$STUB_DIR/after-edit-refuse" ] || mv "$STUB_DIR/after-edit-refuse" "$STUB_DIR/refuse"
      if [ -f "$STUB_DIR/lost-answer" ]; then echo "gh: HTTP 502" >&2; exit 1; fi
      [ "$5" != --jq ] || echo "https://github.com/ourostack/example/pull/5#issuecomment-$id"
      exit ;;
    "api --method DELETE repos/ourostack/example/issues/comments/1"[0-9][0-9]" "*) save_pr --arg id "IC_${4##*/}" '.comments |= map(select(.id != $id))'; exit ;;
    "pr comment https://github.com/ourostack/example/pull/5 --body "*)
      id=$(jq '.comments | length + 101' "$STUB_DIR/pr")
      save_pr --arg id "$id" --arg body "$5" '.comments += [{id: ("IC_" + $id), authorAssociation: "OWNER", author: {login: "alice"}, body: $body, url: "https://github.com/ourostack/example/pull/5#issuecomment-\($id)"}]'
      bob_at after-edit; echo "https://github.com/ourostack/example/pull/5#issuecomment-$id"; exit ;;
  esac
fi
case "$*" in
  "api repos/ourostack/example/issues/"*"/timeline?"*) if [ -f "$STUB_DIR/timeline" ]; then gh_jq "${@: -1}" "$STUB_DIR/timeline"; else gh_jq "${@: -1}" <<<'[]'; fi ;;
  "api graphql -f query=query{nodes(ids:"*textEdits*) [ -f "$STUB_DIR/pull-texts" ] || { echo "gh: Bad Gateway (HTTP 502)" >&2; exit 1; }; gh_jq "${@: -1}" "$STUB_DIR/pull-texts" ;;
  "api repos/ourostack/example/pulls/7" | "api repos/ourostack/example/pulls/7 --jq "*) # an issue's number. A gh can refuse a session's third identical read.
    echo x >>"$STUB_DIR/asked-7"; [ -n "${MS_DESK_GH_LOOP:-}" ] || [ "$(wc -l <"$STUB_DIR/asked-7")" -le 2 ] || { echo "Read it once later" >&2; exit 75; }
    echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;
  "api repos/ourostack/example/pulls/12"*) # a pull request that a claim names
    [ -f "$STUB_DIR/named-pull" ] || { echo "gh: $(cat "$STUB_DIR/named-pull-fails" 2>/dev/null || echo "Not Found (HTTP 404)")" >&2; exit 1; }
    echo "* a line gh writes beside its answer" >&2
    gh_jq "${@: -1}" "$STUB_DIR/named-pull" ;;
  "api repos/ourostack/example/pulls?state=closed"*) if [ -f "$STUB_DIR/closed-pulls" ]; then gh_jq "${@: -1}" "$STUB_DIR/closed-pulls"; else gh_jq "${@: -1}" <<<'[]'; fi ;;
  "api repos/"*"/git/ref/ouro-claims/"*) echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;
  "repo view "*"nameWithOwner,defaultBranchRef"*)
    if [ -f "$STUB_DIR/fork" ]; then
      case "$3" in
        --json) cat "$STUB_DIR/fork" ;;
        ourostack/example|contributor/example) echo "$3 main" ;;
        *) echo "contributor/example main true" ;;
      esac
    else echo "ourostack/example main"; fi ;;
  "repo view "*"nameWithOwner"*) echo "ourostack/example" ;;
  "api repos/ourostack/example --jq .default_branch") cat "$STUB_DIR/default-branch" 2>/dev/null || echo main ;; # main, unless the file names another
  "api repos/ourostack/example/collaborators/"*"/permission --jq .permission") if [[ "$*" == *"/mallory/"* ]]; then echo read; else echo write; fi ;;
  "api repos/ourostack/example --jq .full_name") echo "ourostack/example" ;;
  "api repos/ourostack/example --jq "*.default_branch*) echo "ourostack/example main false" ;;
  # The branch's own pull request over REST, from $STUB_DIR/rest-own.
  "api -X GET repos/ourostack/example/pulls -f state=open -f head=ourostack:feature --jq "*) (cat "$STUB_DIR/rest-own" 2>/dev/null || echo "[]") | gh_jq "${@: -1}" || exit 1 ;;
  # A $STUB_DIR/allowance file says how many of 15,000 calls are left, back to full at 12:58 UTC.
  "api -i repos/ourostack/.github")
    [ ! -f "$STUB_DIR/allowance" ] || printf 'HTTP/2.0 200 OK\r\nX-Ratelimit-Limit: 15000\r\nX-Ratelimit-Remaining: %s\r\nX-Ratelimit-Reset: 1767272280\r\n\r\n{}\n' "$(cat "$STUB_DIR/allowance")" ;;
  "api repos/ourostack/example/commits/"*"/pulls "*) [ ! -f "$STUB_DIR/commit-pulls-refused" ] || exit 1; (cat "$STUB_DIR/commit-pulls" 2>/dev/null || echo '[]') | gh_jq "${@: -1}" ;;
  "api user "*) # by-folder: a gh that picks the account by the folder's repository
    if [ -f "$STUB_DIR/by-folder" ] && [[ $(git remote get-url origin 2>/dev/null) != https://github.com/ourostack/example.git ]]; then echo somebody-else; else echo alice; fi ;;
  "api -i rate_limit") printf 'HTTP/2.0 200 OK\r\nDate: %s\r\n\r\n{}\n' "$(jq -nr '(env.OURO_PR_NOW // "1800000000") | tonumber | strftime("%a, %d %b %Y %H:%M:%S GMT")')" ;;
  # An "activity" file has the pushes as GitHub returns them, and the script's own jq reads it.
  # An "activity-by-ref" file has them for each branch, and none for any other. Whether a gh that keeps answers may give its own copy is in fresh-activity.
  "api --method GET repos/ourostack/example/activity "*) echo "asked within ${MS_DESK_GH_CACHE_TTL:-60}s" >>"$STUB_DIR/fresh-activity"; if [ -f "$STUB_DIR/activity-by-ref" ]; then all=$*; ref=${all#*ref=refs/heads/}; jq --arg ref "${ref%% -F *}" '.[$ref] // []' "$STUB_DIR/activity-by-ref" | gh_jq "${@: -1}"; elif [ -f "$STUB_DIR/activity" ]; then gh_jq "${@: -1}" <"$STUB_DIR/activity"; else echo read; cat "$STUB_DIR/pushed-at" 2>/dev/null; fi ;; # "read": it was a list
  "api --method GET repos/ourostack/example/issues/"*"/comments "*) ;;
  "api --method POST repos/ourostack/example/issues/"*"/comments "*"<!-- ouro-claim: "*)
    printf '%s' "${@: -1}" >"$STUB_DIR/posted"
    if [ -f "$STUB_DIR/after-comment" ]; then cat "$STUB_DIR/after-comment" >"$STUB_DIR/events"
    else
      all=$*; by=${all##*<!-- ouro-claim: }; from=${all##* from }; kind=claim
      case "$all" in *"Taken over by "*) kind=takeover; echo "by|${by%% *}|alice|$OURO_PR_NOW|now|https://example.test/7#issuecomment-2" >>"$STUB_DIR/events" ;; esac
      echo "$kind|${by%% *}|${from%%:*}|$OURO_PR_NOW|now|https://example.test/7#issuecomment-2" >>"$STUB_DIR/events"
    fi
    echo "https://example.test/7#issuecomment-2" ;;
  "api repos/ourostack/example/issues/comments/"*)
    if [ -f "$STUB_DIR/edited" ]; then echo false; elif [ ! -f "$STUB_DIR/posted" ]; then echo true
    else jq -Rs '{created_at: "now", updated_at: "now", body: sub("^body="; "")}' "$STUB_DIR/posted" | gh_jq "${@: -1}"; fi ;;
  "api --method DELETE repos/ourostack/example/issues/comments/"*)
    id=${4##*/}; grep -v "#issuecomment-$id\$" "$STUB_DIR/events" >"$STUB_DIR/kept"; mv "$STUB_DIR/kept" "$STUB_DIR/events" ;;
  # An "on-assign" file is run once inside an assignment, just before GitHub applies it: what somebody else, such as a maintainer, does then.
  "api --method POST repos/ourostack/example/issues/"*"/assignees "*)
    # shellcheck disable=SC1091 # a test writes it
    if [ -f "$STUB_DIR/on-assign" ]; then mv "$STUB_DIR/on-assign" "$STUB_DIR/on-assign-now"; . "$STUB_DIR/on-assign-now"; fi
    [ -f "$STUB_DIR/ignore-assignee" ] || echo "bob,alice" ;;
  "api --method POST "*) ;;
  "api --method DELETE repos/ourostack/example/issues/"*"/assignees "*)
    [ ! -f "$STUB_DIR/after-unassign" ] || cat "$STUB_DIR/after-unassign" >"$STUB_DIR/events"
    if [ -f "$STUB_DIR/ignore-assignee" ]; then echo "bob,alice"; else echo bob; fi ;;
  "api repos/ourostack/example/pulls?"*"&page="*)
    [ ! -f "$STUB_DIR/fail" ] || exit 1
    # A $STUB_DIR/open-pulls file has them as GitHub does, and the script's own jq reads it.
    if [ -f "$STUB_DIR/open-pulls" ]; then gh_jq "${@: -1}" "$STUB_DIR/open-pulls"; else jq -Rn '[inputs | split("\t") | select(length > 2) | {html_url: .[0], body: "Relates to #7", head: {ref: .[2], repo: {full_name: .[1]}}}]' "$STUB_DIR/pushes" | gh_jq "${@: -1}"; fi ;;
  "api --paginate repos/ourostack/example/issues/5/comments?per_page=100") cat "$STUB_DIR/rest-comments" 2>/dev/null ||
    jq '[.comments[]? | {node_id: .id, body, html_url: .url, author_association: .authorAssociation, user: {login: .author.login}}]' "$STUB_DIR/pr" 2>/dev/null || echo "[]" ;;
  # 21 is an open pull request in every repository, and 22 a closed one.
  "api repos/ourostack/"*"/issues/2"[12]" --jq .pull_request "*)
    [ ! -f "$STUB_DIR/fail" ] || exit 1
    state=open; case "$*" in *"/issues/22 "*) state=closed ;; esac
    jq -n --arg state "$state" '{pull_request: {}, state: $state}' | gh_jq "${@: -1}" ;;
  "api "*"repos/ourostack/example/issues/"*)
    [ ! -f "$STUB_DIR/fail" ] || exit 1
    case "$*" in
      *"/comments"*)
        echo last; cat "$STUB_DIR/events"
        # What the comments become once they've been read: another run posted in between.
        if [ -f "$STUB_DIR/after-read" ]; then mv "$STUB_DIR/after-read" "$STUB_DIR/events"; fi ;;
      *assignees*pull_request*)
        pull=""; [ ! -f "$STUB_DIR/is-pull" ] || pull=pull
        echo "$(cat "$STUB_DIR/state")|$(cat "$STUB_DIR/assignees" 2>/dev/null)|$pull" ;;
      *assignees*) echo "$(cat "$STUB_DIR/state")|$(cat "$STUB_DIR/assignees" 2>/dev/null)" ;;
      *'if .pull_request then'*)
        if [ -f "$STUB_DIR/status-pull" ] || [ -f "$STUB_DIR/is-pull" ]; then echo pull; else cat "$STUB_DIR/state"; fi ;;
      *) cat "$STUB_DIR/state" ;;
    esac ;;
  "pr list "*" --json url,title,body,createdAt") cat "$STUB_DIR/opened-meanwhile" 2>/dev/null || echo "[]" ;;
  "pr list "*)
    [ ! -f "$STUB_DIR/fail" ] || exit 1
    echo "[]" ;;
  "pr view https://github.com/ourostack/example/pull/9 --json comments --jq "*)
    echo "" ;;
  "pr view 6 --json url --jq .url")
    [ -f "$STUB_DIR/target-pr" ] || exit 1
    jq -r .url "$STUB_DIR/target-pr" ;;
  "pr view https://github.com/ourostack/example/pull/6 --json comments --jq "*)
    [ -f "$STUB_DIR/target-pr" ] || exit 1
    jq -r "${@: -1}" "$STUB_DIR/target-pr" ;;
  "api repos/ourostack/example/pulls/6 --jq .state")
    [ -f "$STUB_DIR/target-pr" ] || exit 1
    cat "$STUB_DIR/target-pr-state" 2>/dev/null || echo open ;;
  "pr view "*" --json title,body --jq "*) # the published text, from $STUB_DIR/published
    [ -f "$STUB_DIR/published" ] || exit 1
    gh_jq "${@: -1}" "$STUB_DIR/published" ;;
  "pr view "*)
    [[ ! "$3" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+#[0-9]+$ ]] || exit 1
    if [ -f "$STUB_DIR/target-repo" ] && [[ "$*" == *" --json url --jq .url" ]]; then
      repo=${GH_REPO:-ourostack/example}
      args=("$@")
      for ((i=0; i<${#args[@]}; i++)); do
        case "${args[$i]}" in -R|--repo) repo=${args[$((i+1))]} ;; esac
      done
      case "$3" in https://github.com/*) echo "$3" ;; *) echo "https://github.com/$repo/pull/$3" ;; esac
      exit
    fi
    if [ -f "$STUB_DIR/fork" ] && [ "$3" = reversed ]; then
      echo '{"number":8,"state":"OPEN","url":"https://github.com/ourostack/example/pull/8","baseRefName":"main"}' | gh_jq "${@: -1}"
      exit
    fi
    [ -f "$STUB_DIR/pr" ] || { echo "no pull requests found for branch \"$3\"" >&2; exit 1; }
    if [[ "$*" == *"headRefOid,changedFiles,statusCheckRollup"* || "$*" == *"headRefOid,statusCheckRollup"* ]]; then
      if [ -f "$STUB_DIR/late-check" ] || [ -f "$STUB_DIR/moved-base" ]; then
        n=$(($(cat "$STUB_DIR/workflow-reads" 2>/dev/null || echo 0) + 1)); echo "$n" >"$STUB_DIR/workflow-reads"
        if [ "$n" -ge 2 ]; then
          if [ -f "$STUB_DIR/late-check" ]; then
            jq '.statusCheckRollup = [{"name":"late"}]' "$STUB_DIR/pr" >"$STUB_DIR/pr-new"; mv "$STUB_DIR/pr-new" "$STUB_DIR/pr"
          fi
          if [ -f "$STUB_DIR/moved-base" ]; then
            jq '.baseRefOid = "base2"' "$STUB_DIR/pr" >"$STUB_DIR/pr-new"; mv "$STUB_DIR/pr-new" "$STUB_DIR/pr"
          fi
        fi
      fi
      changed=$(cat "$STUB_DIR/changed-files" 2>/dev/null || echo 1)
      jq --argjson changed "$changed" '. + {changedFiles: $changed, statusCheckRollup: (.statusCheckRollup // [])}' "$STUB_DIR/pr"; exit
    fi
    gh_jq "${@: -1}" "$STUB_DIR/pr" || exit 1 ;;
  "api repos/ourostack/example/pulls/5 --jq .commits"*)
    cat "$STUB_DIR/commit-count" 2>/dev/null || echo 1 ;;
  # Over REST: $STUB_DIR/rest-pull is the pull request as GitHub has it, $STUB_DIR/tip its branch's newest commit if that's
  # another, and a $STUB_DIR/rest-merge-fails file refuses its merge.
  "api repos/ourostack/example/git/ref/heads/feature "*) cat "$STUB_DIR/tip" 2>/dev/null || jq -r .head.sha "$STUB_DIR/rest-pull" ;;
  "api repos/ourostack/example/pulls/"[59]" --jq "*)
    if [ -f "$STUB_DIR/rest-pull" ]; then gh_jq "${@: -1}" "$STUB_DIR/rest-pull"; exit; fi
    case "$*" in
      *"--jq .commits"*) cat "$STUB_DIR/commit-count" 2>/dev/null || echo 1 ;;
      *"--jq .stack.number"*) [ ! -f "$STUB_DIR/stack-pr" ] || gh_jq "${@: -1}" "$STUB_DIR/stack-pr" ;;
      *) exit 1 ;;
    esac ;;
  "api --method PUT repos/ourostack/example/pulls/"[59]"/merge "*)
    if [ -f "$STUB_DIR/rest-merge-fails" ]; then echo "gh: Required status check is expected (HTTP 405)" >&2; exit 1; fi ;;
  "api repos/ourostack/example/pulls/"[59]" --jq .stack.number"*)
    [ -f "$STUB_DIR/stack-pr" ] || exit 0
    gh_jq "${@: -1}" "$STUB_DIR/stack-pr" ;;
  "api repos/ourostack/example/pulls/"[59])
    cat "$STUB_DIR/stack-pr" ;;
  "api repos/ourostack/example/stacks/"*)
    cat "$STUB_DIR/stack" ;;
  "api --method PUT repos/ourostack/example/pulls/"[59]"/merge-async "*)
    cat "$STUB_DIR/async-result" ;;
  "api repos/ourostack/example/pulls/"[59]"/merge-async/"*)
    cat "$STUB_DIR/async-poll" ;;
  "api --paginate --slurp repos/ourostack/example/pulls/5/files?per_page=100")
    if [ -f "$STUB_DIR/diff-timeout" ]; then echo "diff timed out" >&2; exit 1; fi
    cat "$STUB_DIR/files" 2>/dev/null || echo '[[{"filename":"README.md","status":"modified"}]]' ;;
  "api repos/ourostack/example/contents/.github/workflows?ref="*)
    if [ -f "$STUB_DIR/workflows-missing" ]; then echo "gh: Not Found (HTTP 404)" >&2; exit 1; fi
    if [[ "$*" == *"ref=base2" ]] && [ -f "$STUB_DIR/workflows-base2" ]; then cat "$STUB_DIR/workflows-base2"; exit; fi
    if [[ "$*" == *"ref=head1" ]] && [ -f "$STUB_DIR/workflows-head" ]; then cat "$STUB_DIR/workflows-head"; exit; fi
    cat "$STUB_DIR/workflows" 2>/dev/null || echo '[]' ;;
  "api repos/ourostack/example/contents?ref="*)
    cat "$STUB_DIR/root-contents" ;;
  "api repos/ourostack/example/contents/.github?ref="*)
    cat "$STUB_DIR/github-contents" ;;
  "api -H Accept: application/vnd.github.raw repos/ourostack/example/contents/.github/workflows/"*)
    if [[ "$*" == *"ref=head1" ]]; then cat "$STUB_DIR/workflow-head"; exit; fi
    cat "$STUB_DIR/workflow" ;;
  "api --paginate repos/ourostack/example/compare/base1...head1?per_page=100 "*)
    [ ! -f "$STUB_DIR/commits-fail" ] || exit 1
    [ -f "$STUB_DIR/commits" ] || exit 0
    gh_jq "${@: -1}" "$STUB_DIR/commits" ;;
  "api -i repos/ourostack/example/pulls/"*) printf 'HTTP/2.0 200 OK\r\n\r\nopen|false|clean|head1|false\n' ;;
  "api -i repos/ourostack/example/commits/head1/check-runs"*)
    if [ -f "$STUB_DIR/pending-check" ]; then
      n=$(($(cat "$STUB_DIR/pending-reads" 2>/dev/null || echo 0) + 1)); echo "$n" >"$STUB_DIR/pending-reads"
      if [ "$n" -eq 1 ]; then printf 'HTTP/2.0 200 OK\r\n\r\ntotal 1\npending\n'; exit; fi
    fi
    printf 'HTTP/2.0 200 OK\r\n\r\ntotal 0\n' ;;
  "api -i repos/ourostack/example/commits/head1/status"*) printf 'HTTP/2.0 200 OK\r\n\r\n' ;;
  # Where it is in its queue, and what is behind: only the pull requests asked about, and nothing when a number isn't one.
  "api graphql "*"entries(first:100)"*)
    [[ ! "$*" =~ pullRequest\(number:(0|[^\)]*[^0-9\)]) ]] || exit 1
    asked=$(grep -oE 'p[0-9]+:pullRequest' <<<"$*" | cut -d: -f1 || true)
    jq --arg asked "$asked" '($asked | split("\n")) as $asked | .data.repository |= with_entries(select(.key == "nameWithOwner" or (.key | IN($asked[]))))' "$STUB_DIR/queue-place" 2>/dev/null || exit 1 ;;
  # Taking a pull request out of the merge queue leaves it as $STUB_DIR/after-dequeue says.
  "api graphql "*dequeuePullRequest*) [ ! -f "$STUB_DIR/after-dequeue" ] || mv "$STUB_DIR/after-dequeue" "$STUB_DIR/merge-status" ;;
  "api graphql --paginate "*'object(oid:'*) gh_jq "${@: -1}" "$STUB_DIR/queue-checks" ;;
  "api graphql "*isInMergeQueue*)
    if [ ! -f "$STUB_DIR/merge-status" ]; then
      [[ "$*" == *"resource(url:"* ]] || exit 1
      echo off; exit 0
    fi
    gh_jq "${@: -1}" "$STUB_DIR/merge-status" ;;
  "api graphql --paginate "*mergeStateStatus*) # what watch.sh judges a pull request by
    if [ -f "$STUB_DIR/pr-after-checks" ]; then cp "$STUB_DIR/pr-after-checks" "$STUB_DIR/pr"; fi
    how=SUCCESS; [ ! -f "$STUB_DIR/checks-fail" ] || how=FAILURE
    nodes="[{\"name\":\"ci\",\"conclusion\":\"$how\",\"isRequired\":false,\"startedAt\":\"2026-01-01T00:00:00Z\"}]"; [ ! -f "$STUB_DIR/no-checks" ] || nodes="[]"
    jq -rn "{data:{repository:{pullRequest:{state:\"OPEN\",isDraft:false,mergeStateStatus:\"CLEAN\",commits:{nodes:[{commit:{committedDate:\"2026-01-01T00:00:00Z\",statusCheckRollup:{contexts:{nodes:$nodes}}}}]}}}}} | ${*: -1}" ;;
  "api graphql "*refUpdateRule*) # how the branch takes a merge: $STUB_DIR/queue's repository, with $STUB_DIR/rules as GraphQL has them
    if [ -f "$STUB_DIR/required-after-first" ] || [ -f "$STUB_DIR/late-check-after-rules" ] || [ -f "$STUB_DIR/retarget-after-rules" ] || [ -f "$STUB_DIR/truncated-after-first" ] || [ -f "$STUB_DIR/rules-refused-after-first" ] || [ -f "$STUB_DIR/rules-malformed-after-first" ]; then
      n=$(($(cat "$STUB_DIR/branch-looks" 2>/dev/null || echo 0) + 1)); echo "$n" >"$STUB_DIR/branch-looks"
      if [ "$n" -ge 2 ]; then
        [ ! -f "$STUB_DIR/rules-refused-after-first" ] || exit 1
        [ ! -f "$STUB_DIR/required-after-first" ] || cp "$STUB_DIR/required-after-first" "$STUB_DIR/rules"
        [ ! -f "$STUB_DIR/rules-malformed-after-first" ] || echo '[{"type":"required_status_checks","parameters":{}}]' >"$STUB_DIR/rules"
        if [ -f "$STUB_DIR/late-check-after-rules" ]; then
          jq '.statusCheckRollup = [{"name":"late"}]' "$STUB_DIR/pr" >"$STUB_DIR/pr-new"; mv "$STUB_DIR/pr-new" "$STUB_DIR/pr"
        fi
        if [ -f "$STUB_DIR/retarget-after-rules" ]; then
          jq '.baseRefName = "other"' "$STUB_DIR/pr" >"$STUB_DIR/pr-new"; mv "$STUB_DIR/pr-new" "$STUB_DIR/pr"
        fi
      fi
    fi
    truncated=false
    if [ -f "$STUB_DIR/truncated-after-first" ] && [ "${n:-0}" -ge 2 ]; then truncated=true; fi
    jq -n --argjson truncated "$truncated" --slurpfile queue <(cat "$STUB_DIR/queue" 2>/dev/null) --slurpfile rules <(cat "$STUB_DIR/rules" 2>/dev/null) '
      {data: {repository: ({squashMergeAllowed: true, autoMergeAllowed: false} + ($queue[0].data.repository // {}) + {ref: {rules: {pageInfo:{hasNextPage:$truncated}, nodes:
        [$rules[0] // [] | .[] | {type: (.type | ascii_upcase), parameters: {requiredStatusChecks: .parameters.required_status_checks}}]}}})}}' | gh_jq "${@: -1}" ;;
  "api graphql "*)
    [ -f "$STUB_DIR/queue" ] || exit 0
    gh_jq "${@: -1}" "$STUB_DIR/queue" ;;
  "api repos/ourostack/example/rules/branches/"*)
    # Like gh, which prints GitHub's error even with --jq.
    if [ -f "$STUB_DIR/rules-fail" ]; then printf '{\n  "message": "API rate limit exceeded",\n  "status": "403"\n}\n'; exit 1; fi
    [ -f "$STUB_DIR/rules" ] || exit 0
    gh_jq "${@: -1}" "$STUB_DIR/rules" ;;
  "api repos/ourostack/example/branches/main --jq .protection"*) echo 0 ;;
  "api repos/ourostack/example --jq "*) echo "true --squash" ;;
  "pr merge --auto "*)
    if [ -f "$STUB_DIR/stack-pr" ]; then echo "GraphQL: Auto-merge is not supported for stacked pull requests." >&2; exit 1; fi
    left=$(cat "$STUB_DIR/merge-fails" 2>/dev/null || echo 0)
    if [ "$left" -gt 0 ]; then echo $((left - 1)) >"$STUB_DIR/merge-fails"; [ ! -f "$STUB_DIR/pr-while-waiting" ] || mv "$STUB_DIR/pr-while-waiting" "$STUB_DIR/pr"; { cat "$STUB_DIR/merge-error" 2>/dev/null || echo "HTTP 502"; } >&2; exit 1; fi ;;
  "pr merge --squash "*)
    if [ -f "$STUB_DIR/stack-pr" ]; then echo "GraphQL: This pull request is part of a stack." >&2; exit 1; fi
    echo "merged by gh"; echo "warning from gh" >&2 ;;
  "api repos/"*"&per_page=100&page="*) echo last ;; # an empty list, in any other repository
  "pr create --help") cat "$STUB_DIR/create-help" ;;
  "pr create "*)
    left=$(cat "$STUB_DIR/create-fails" 2>/dev/null || echo 0)
    if [ "$left" -gt 0 ]; then echo $((left - 1)) >"$STUB_DIR/create-fails"; cat "$STUB_DIR/create-error" >&2; exit 1; fi
    while [ $# -gt 1 ]; do [ "$1" != --body-file ] || cp "$2" "$STUB_DIR/created-body"; shift; done
    echo "https://github.com/ourostack/example/pull/9" ;;
esac
exit 0
