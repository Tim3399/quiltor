# The gate container "quiltor-gates" (T-496, D-568): heavy local checks run here, under one
# shared CPU and memory limit, instead of directly on the Windows machine.
#
# Do not build this by hand with made-up versions. `node tools/dev/gate.mjs --print-build`
# prints the build command with every version read from its source file:
#   UBUNTU_IMAGE       distribution/containers/base-images.json webRuntime.reference
#   NODE_IMAGE         distribution/containers/base-images.json nodeBuild.reference, whose tag
#                      must carry distribution/toolchains.json releaseToolchains.node
#   PYTHON_VERSION     distribution/toolchains.json releaseToolchains.python (3.12.10, D-572)
#   RUST_VERSION       rust-toolchain.toml [toolchain].channel
#   PLAYWRIGHT_VERSION package.json devDependencies["@playwright/test"]
#   RUFF_VERSION       distribution/toolchains.json pythonBuildTools.ruff
#   HATCHLING_VERSION  distribution/toolchains.json pythonBuildTools.hatchling
#
# The lint binaries (actionlint, hadolint, shellcheck, osv-scanner, cargo-deny) come from the
# URLs in toolchains.json lintTools and are checked against its sha256 (D-573).
#
# The image carries no sources and no node_modules. Worktrees are bind-mounted at run time,
# node_modules for Linux live in the volume quiltor-gates-nm (see tools/dev/GATES.md).

ARG UBUNTU_IMAGE
ARG NODE_IMAGE
ARG PYTHON_VERSION=3.12.10

# Ubuntu 24.04 as the CI runners (ubuntu-24.04): Debian bookworm laid text out a fraction of a
# pixel differently, so the linux visual baselines failed here and passed there (D-664, T-542).
# Node and Python are the official builds, at the versions toolchains.json names; both are made
# on bookworm, whose older glibc they keep working with here.
# Python comes by tag: base-images.json pins no image of this version.
FROM python:${PYTHON_VERSION} AS python

# Node and the base are pinned by digest in base-images.json and handed in by gate.mjs.
# hadolint ignore=DL3006
FROM ${NODE_IMAGE} AS node
# hadolint ignore=DL3006
FROM ${UBUNTU_IMAGE}

ARG RUST_VERSION
ARG PLAYWRIGHT_VERSION
ARG RUFF_VERSION
ARG HATCHLING_VERSION

# What the Debian node image brought along and Ubuntu's base does not (curl, git, a C
# linker for cargo clippy, ps), then the libraries the copied Python's modules link against.
# No version pins (DL3008): the Ubuntu archive drops superseded versions.
# hadolint ignore=DL3008
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      build-essential ca-certificates curl git openssl procps unzip xz-utils \
      libbz2-1.0 libdb5.3t64 libexpat1 libffi8 libgdbm-compat4t64 libgdbm6t64 liblzma5 \
      libncursesw6 libnsl2 libreadline8t64 libsqlite3-0 libssl3t64 libtirpc3t64 libuuid1 \
      tzdata zlib1g \
 && rm -rf /var/lib/apt/lists/*
# As on the CI runner; the official images set none or their own.
ENV LANG=C.UTF-8

COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/include/node/ /usr/local/include/node/
COPY --from=node /usr/local/lib/node_modules/ /usr/local/lib/node_modules/
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
 && node --version && npm --version

# Python from the official image, copied whole: interpreter, stdlib, pip and the shared library.
# The import fails the build when a library of the list above is missing.
COPY --from=python /usr/local/bin/ /usr/local/bin/
COPY --from=python /usr/local/lib/ /usr/local/lib/
COPY --from=python /usr/local/include/ /usr/local/include/
RUN ldconfig && python3.12 -c "import bz2, ctypes, lzma, readline, sqlite3, ssl, uuid, zlib"

# Python tools in their own venv, as the CI job installs them (.github/workflows/test.yml).
# The project itself is not installed: gate.mjs sets PYTHONPATH=src for the mounted worktree,
# so only its declared dependencies are installed here, read from pyproject.toml.
ENV VIRTUAL_ENV=/opt/venv PATH=/opt/venv/bin:$PATH
COPY pyproject.toml /tmp/quiltor/pyproject.toml
COPY distribution/lint-tools.requirements.txt /tmp/quiltor/lint-tools.requirements.txt
RUN python3.12 -m venv /opt/venv \
 && python -c "import tomllib; print('\n'.join(tomllib.load(open('/tmp/quiltor/pyproject.toml','rb'))['project']['dependencies']))" > /tmp/quiltor/deps.txt \
 && python -m pip install --no-cache-dir -r /tmp/quiltor/deps.txt "pystray>=0.19" "Pillow>=10" "hatchling==${HATCHLING_VERSION}" "ruff==${RUFF_VERSION}" \
 && python -m pip install --no-cache-dir --require-hashes --only-binary=:all: -r /tmp/quiltor/lint-tools.requirements.txt \
 && rm -rf /tmp/quiltor

# From here on every RUN goes through bash with pipefail: a failing curl in `curl … | sh`
# fails the build instead of piping nothing into sh (hadolint DL4006). It is set here, not at
# the top, so the Python layers above keep their build cache.
SHELL ["/bin/bash", "-o", "pipefail", "-c"]

# Rust for `cargo fmt --check` in `npm run check`, at the version rust-toolchain.toml pins.
ENV RUSTUP_HOME=/opt/rustup CARGO_HOME=/opt/cargo PATH=/opt/cargo/bin:/opt/venv/bin:$PATH
RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
    | sh -s -- -y --no-modify-path --profile minimal --default-toolchain "${RUST_VERSION}" -c rustfmt -c clippy \
 && chmod -R a+rwX /opt/rustup /opt/cargo

# Chromium and Firefox at the Playwright version of package-lock.json, with their system
# packages. The image keeps no node_modules (they live in the volume, see gate.mjs), so only
# playwright-core is fetched: the tarball the lock entry names, checked against the lock's
# integrity hash and version, then removed after the install. The browsers stay in the image,
# so a new lock hash does not download them again.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
COPY package-lock.json /tmp/pw/package-lock.json
WORKDIR /tmp/pw
# The single quotes hold JavaScript: ${e.version} is a template literal for node, not for the
# shell, so SC2016 does not apply.
# hadolint ignore=SC2016
RUN set -e; \
    node -e 'const e=require("./package-lock.json").packages["node_modules/playwright-core"]; if (e.version !== process.argv[1]) { console.error(`playwright-core ${e.version} in the lock, ${process.argv[1]} expected`); process.exit(1); } console.log(e.resolved, e.integrity)' "${PLAYWRIGHT_VERSION}" > entry.txt; \
    read -r url integrity < entry.txt; \
    curl --proto '=https' --tlsv1.2 -fsSL -o core.tgz "$url"; \
    test "sha512-$(openssl dgst -sha512 -binary core.tgz | base64 -w0)" = "$integrity"; \
    mkdir core && tar -xzf core.tgz -C core --strip-components=1; \
    node core/cli.js install --with-deps chromium firefox; \
    rm -rf /tmp/pw

# CI-only linters from the GitHub release URLs in toolchains.json, each checked against the
# sha256 listed there; a mismatch fails the build.
COPY distribution/toolchains.json /tmp/lint/toolchains.json
WORKDIR /tmp/lint
RUN set -e; \
    node -e 'const t=require("./toolchains.json").lintTools; for (const n of ["actionlint","hadolint","shellcheck","osv-scanner","cargo-deny"]) console.log(n, t[n].downloadUrl, t[n].sha256)' > list.txt; \
    while read -r name url sha; do \
      file="$name.download"; \
      curl --proto '=https' --tlsv1.2 -fsSL -o "$file" "$url"; \
      echo "$sha  $file" | sha256sum -c -; \
      mkdir -p "x-$name"; \
      case "$url" in \
        *.tar.gz) tar -xzf "$file" -C "x-$name" ;; \
        *.tar.xz) tar -xJf "$file" -C "x-$name" ;; \
        *) cp "$file" "x-$name/$name" ;; \
      esac; \
      bin="$(find "x-$name" -type f -name "$name" | head -n1)"; \
      test -n "$bin"; \
      install -m 0755 "$bin" "/usr/local/bin/$name"; \
    done < list.txt; \
    actionlint -version; hadolint --version; shellcheck --version; osv-scanner --version; cargo-deny --version; \
    rm -rf /tmp/lint

# A real window for tests/desktop/window_smoke.py (T-460, D-732): pywebview's GTK backend with
# WebKitGTK, started under Xvfb (installed by the Playwright system packages above). It lives in
# a venv of its own, /opt/desktop-venv, and only the smoke uses it
# (`tools/dev/window-smoke-container.sh`): in /opt/venv PyGObject and pywebview would let pyright
# see real types and turn lint:pyright red on code written for the stubs of the Windows and macOS
# builds. PyGObject is built for this Python, hence the headers; the compiler comes with
# build-essential above. libgirepository1.0-dev has the girepository-1.0 headers, and PyGObject
# from 3.51 on needs girepository-2.0, hence the upper bound. pywebview and pystray are the
# versions of the desktop locks (distribution/desktop/{macos,windows}/direct/requirements.lock).
# hadolint ignore=DL3008
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      gir1.2-webkit2-4.1 gir1.2-gtk-3.0 libgirepository1.0-dev libcairo2-dev pkg-config \
 && rm -rf /var/lib/apt/lists/*
COPY pyproject.toml /tmp/quiltor/pyproject.toml
RUN python3.12 -m venv /opt/desktop-venv \
 && python -c "import tomllib; print('\n'.join(tomllib.load(open('/tmp/quiltor/pyproject.toml','rb'))['project']['dependencies']))" > /tmp/quiltor/deps.txt \
 && /opt/desktop-venv/bin/python -m pip install --no-cache-dir -r /tmp/quiltor/deps.txt "pystray==0.19.5" "Pillow>=10" "PyGObject<3.51" "pycairo>=1.20" "pywebview==6.2.1" \
 && rm -rf /tmp/quiltor

# git for worktrees without any GIT_* variable in the run's environment (F-496-1, D-582):
# the wrapper finds a worktree's repository from its .git file and passes the paths as
# arguments. The mounted checkout belongs to another user, hence safe.directory.
WORKDIR /
COPY tools/dev/gates-git.sh /usr/local/bin/git
RUN sed -i 's/\r$//' /usr/local/bin/git && chmod 0755 /usr/local/bin/git \
 && /usr/bin/git config --system safe.directory '*' \
 && test "$(command -v git)" = /usr/local/bin/git

ENV PYTHONDONTWRITEBYTECODE=1
WORKDIR /repo
CMD ["sleep", "infinity"]
