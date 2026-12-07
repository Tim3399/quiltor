#!/bin/sh
# git in the gate container (T-496, F-496-1). Installed in the image as /usr/local/bin/git,
# ahead of /usr/bin/git on PATH.
#
# A worktree's .git file names its git directory by a Windows path
# (gitdir: C:/…/.git/worktrees/<name>), which does not exist in the container. When git runs
# inside such a worktree, this wrapper passes the container paths as arguments. It sets no
# GIT_* variable: tests that build their own scratch repository elsewhere get plain git, and
# nothing they start inherits the worktree (D-582). Outside a worktree, or when GIT_DIR is
# already set, it is plain git.
real=/usr/bin/git

if [ -z "${GIT_DIR:-}" ]; then
  d=$(pwd -P)
  while :; do
    if [ -e "$d/.git" ]; then
      if [ -f "$d/.git" ]; then
        g=$(sed -n 's/^gitdir: //p' "$d/.git" | tr -d '\r')
        case "$g" in
          [A-Za-z]:/*/.git/worktrees/*)
            name=${g##*/.git/worktrees/}
            if [ -d "/repo/.git/worktrees/$name" ]; then
              exec "$real" --no-optional-locks -c safe.directory='*' \
                --git-dir="/repo/.git/worktrees/$name" --work-tree="$d" "$@"
            fi
            ;;
        esac
      fi
      break
    fi
    [ "$d" = / ] && break
    d=$(dirname "$d")
  done
fi

exec "$real" "$@"
