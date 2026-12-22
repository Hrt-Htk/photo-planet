#!/bin/sh
# Scan what is about to become public for private information.
#   check-private.sh <remote>        pre-push hook (reads the pushed refs on stdin)
#   check-private.sh --text <file>   scan an issue or PR body before posting it
# The word list is local and never committed: <git common dir>/info/private-values,
# one literal string per line. The scan fails when the list is missing.
set -eu

[ $# -ge 1 ] || {
    echo "usage: check-private.sh --text <file> (the pre-push hook passes the remote name)" >&2
    exit 2
}

list=$(git rev-parse --git-common-dir)/info/private-values
if ! grep -q '[^[:space:]]' "$list" 2>/dev/null; then
    echo "private scan: word list missing or empty: $list" >&2
    exit 1
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# Entries of 4 characters or fewer match whole words only, longer ones anywhere.
grep '[^[:space:]]' "$list" | awk -v s="$tmp/short" -v l="$tmp/words" '{ print > (length($0) <= 4 ? s : l) }'
touch "$tmp/short" "$tmp/words"

# Private IPv4 ranges, Tailscale names and home paths.
shapes='(?<![0-9.])(10\.[0-9]{1,3}|192\.168|172\.(1[6-9]|2[0-9]|3[01])|100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7]))(\.[0-9]{1,3}){2}(?![0-9.])|[a-z0-9-]+\.ts\.net|/home/(?!node\b)[a-z]+/'
# Media outside these folders may show real people or carry EXIF data.
media='\.(jpe?g|png|gif|webp|heic|tiff?|mp4|mov|avi|webm|pdf)$'
media_ok='^(server/test/fixtures|docs/media|web/public)/'
status=0

scan() { # <file> <label>
    {
        grep -a -i -F -n -f "$tmp/words" -- "$1" || true
        grep -a -i -w -F -n -f "$tmp/short" -- "$1" || true
    } >"$tmp/hits"
    if [ -s "$tmp/hits" ]; then
        echo "private scan: private word in $2:" >&2
        cut -c1-160 "$tmp/hits" >&2
        status=1
    fi
    if grep -a -i -P -n -e "$shapes" -- "$1" >"$tmp/hits"; then
        echo "private scan: private address or path in $2:" >&2
        cut -c1-160 "$tmp/hits" >&2
        status=1
    fi
}

if [ "${1:-}" = "--text" ]; then
    scan "$2" "$2"
    exit $status
fi

remote=${1:-origin}
zero='^0+$'
while read -r local_ref local_sha remote_ref _; do
    echo "$local_sha" | grep -Eq "$zero" && continue # branch deletion
    printf '%s\n%s\n' "$local_ref" "$remote_ref" >"$tmp/body"
    [ "$(git cat-file -t "$local_sha")" = tag ] && git cat-file tag "$local_sha" >>"$tmp/body"
    scan "$tmp/body" "ref $remote_ref"

    git rev-list "$local_sha" --not --remotes="$remote" >"$tmp/commits"
    while read -r commit; do
        short=$(git rev-parse --short "$commit")
        git show -s --format='%an <%ae>%n%cn <%ce>%n%B' "$commit" >"$tmp/body"
        scan "$tmp/body" "commit $short message or author"

        git diff-tree --root -r -m --no-commit-id --name-only --diff-filter=d "$commit" >"$tmp/body"
        scan "$tmp/body" "commit $short file names"
        if grep -i -E "$media" "$tmp/body" | grep -v -E "$media_ok" >"$tmp/hits"; then
            echo "private scan: media file in commit $short:" >&2
            cat "$tmp/hits" >&2
            status=1
        fi

        git show --format= --diff-merges=first-parent --text --no-ext-diff --no-textconv "$commit" |
            sed -n '/^+++ /d; s/^+//p' >"$tmp/body"
        scan "$tmp/body" "commit $short added lines"
    done <"$tmp/commits"
done

[ $status -eq 0 ] || echo "private scan: push blocked" >&2
exit $status
