#!/bin/sh
# git in the gate container (T-496, F-496-1). Installed in the image as /usr/local/bin/git,
# ahead of /usr/bin/git on PATH.
#
# A worktree's .git file names its git directory by a host path: a Windows path
# (gitdir: C:/…/.git/worktrees/<name>) or a POSIX path as on macOS
# (gitdir: /…/.git/worktrees/<name>). Neither exists in the container (a POSIX one only by
# accident: it is remapped only when it is missing here). When git works inside such a
# worktree, this wrapper passes the container paths as arguments. It sets no
# GIT_* variable, so nothing a git command starts inherits the worktree.
#
# It decides by the directory git will work in, not by the caller's cwd: every -C is applied
# first. It adds nothing, and is plain git, when
#   - the call creates a repository (init, clone),
#   - the caller names one itself (GIT_DIR, --git-dir, --work-tree),
#   - that directory is not inside a worktree whose .git file names a Windows or a missing POSIX path.
# A test's scratch repository therefore never reaches the worktree's repository (D-582).
#
# GATES_REAL_GIT and GATES_REPO exist only so tools/dev/gate.test.mjs can run this script
# outside the image.
real=${GATES_REAL_GIT:-/usr/bin/git}
repo=${GATES_REPO:-/repo}

# A real git that resolves to this wrapper would exec itself forever.
case "$(command -v "$real" 2>/dev/null)" in
  /usr/local/bin/git | "$0")
    echo "gates-git: real git '$real' is this wrapper" >&2
    exit 2
    ;;
esac

plain() { exec "$real" "$@"; }

[ -n "${GIT_DIR:-}" ] && plain "$@"

dir=$(pwd)
skip=0
next_is_dir=0
for a in "$@"; do
  if [ "$next_is_dir" = 1 ]; then
    case "$a" in
      /* | [A-Za-z]:/*) dir=$a ;;
      *) dir="$dir/$a" ;;
    esac
    next_is_dir=0
    continue
  fi
  if [ "$skip" = 1 ]; then skip=0; continue; fi
  case "$a" in
    -C) next_is_dir=1 ;;
    --git-dir | --git-dir=* | --work-tree | --work-tree=*) plain "$@" ;;
    -c | --namespace | --exec-path | --config-env) skip=1 ;;
    -*) ;;
    init | clone) plain "$@" ;;
    *) break ;;
  esac
done

d=$(cd "$dir" 2>/dev/null && pwd -P) || plain "$@"
while :; do
  if [ -e "$d/.git" ]; then
    if [ -f "$d/.git" ]; then
      g=$(sed -n 's/^gitdir: //p' "$d/.git" | tr -d '\r')
      case "$g" in
        [A-Za-z]:/*/.git/worktrees/* | /*/.git/worktrees/*)
          # A POSIX gitdir that exists here already works: no remap.
          [ -d "$g" ] && break
          name=${g##*/.git/worktrees/}
          if [ -d "$repo/.git/worktrees/$name" ]; then
            exec "$real" --no-optional-locks \
              --git-dir="$repo/.git/worktrees/$name" --work-tree="$d" "$@"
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
