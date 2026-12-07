#!/bin/sh
# git in the gate container (T-496, F-496-1). Installed in the image as /usr/local/bin/git,
# ahead of /usr/bin/git on PATH.
#
# A worktree's .git file names its git directory by a Windows path
# (gitdir: C:/…/.git/worktrees/<name>), which does not exist in the container. When git runs
# inside such a worktree, this wrapper passes the container paths as arguments. It sets no
# GIT_* variable, so nothing a git command starts inherits the worktree.
#
# Plain git, with nothing added, whenever the call could mean another repository: GIT_DIR is
# set, the call names one itself (-C, --git-dir, --work-tree), or it creates one (init, clone).
# A test's scratch repository therefore never reaches the worktree's repository (D-582).
real=/usr/bin/git

plain() { exec "$real" "$@"; }

[ -n "${GIT_DIR:-}" ] && plain "$@"

skip=0
for a in "$@"; do
  if [ "$skip" = 1 ]; then skip=0; continue; fi
  case "$a" in
    -C | --git-dir | --git-dir=* | --work-tree | --work-tree=*) plain "$@" ;;
    -c | --namespace | --exec-path | --config-env) skip=1 ;;
    -*) ;;
    init | clone) plain "$@" ;;
    *) break ;;
  esac
done

d=$(pwd -P)
while :; do
  if [ -e "$d/.git" ]; then
    if [ -f "$d/.git" ]; then
      g=$(sed -n 's/^gitdir: //p' "$d/.git" | tr -d '\r')
      case "$g" in
        [A-Za-z]:/*/.git/worktrees/*)
          name=${g##*/.git/worktrees/}
          if [ -d "/repo/.git/worktrees/$name" ]; then
            exec "$real" --no-optional-locks \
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

plain "$@"
