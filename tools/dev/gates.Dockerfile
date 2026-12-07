# The gate container "quiltor-gates" (T-496, D-568): heavy local checks run here, under one
# shared CPU and memory limit, instead of directly on the Windows machine.
#
# Do not build this by hand with made-up versions. `node tools/dev/gate.mjs --print-build`
# prints the build command with every version read from its source file:
#   NODE_VERSION       distribution/toolchains.json releaseToolchains.node
#   PYTHON_VERSION     the local python:<x> image; defaults to 3.12.14, which is already pulled
#                      (toolchains.json pins 3.12.10 for release builds only)
#   RUST_VERSION       rust-toolchain.toml [toolchain].channel
#   PLAYWRIGHT_VERSION package.json devDependencies["@playwright/test"]
#   RUFF_VERSION       distribution/toolchains.json pythonBuildTools.ruff
#   HATCHLING_VERSION  distribution/toolchains.json pythonBuildTools.hatchling
#
# The image carries no sources and no node_modules. Worktrees are bind-mounted at run time,
# node_modules for Linux live in the volume quiltor-gates-nm (see tools/dev/GATES.md).

ARG NODE_VERSION
ARG PYTHON_VERSION=3.12.14

# The tag without suffix is the one pulled locally (python:3.12.14, Debian bookworm, as the
# node base). COPY merges into /usr/local: node and npm keep their files, no name collides.
FROM python:${PYTHON_VERSION} AS python

FROM node:${NODE_VERSION}-bookworm

ARG RUST_VERSION
ARG PLAYWRIGHT_VERSION
ARG RUFF_VERSION
ARG HATCHLING_VERSION

# Python from the official image, copied whole: interpreter, stdlib, pip and the shared library.
COPY --from=python /usr/local/bin/ /usr/local/bin/
COPY --from=python /usr/local/lib/ /usr/local/lib/
COPY --from=python /usr/local/include/ /usr/local/include/
RUN ldconfig && python3.12 --version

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

# Rust for `cargo fmt --check` in `npm run check`, at the version rust-toolchain.toml pins.
ENV RUSTUP_HOME=/opt/rustup CARGO_HOME=/opt/cargo PATH=/opt/cargo/bin:/opt/venv/bin:$PATH
RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
    | sh -s -- -y --no-modify-path --profile minimal --default-toolchain "${RUST_VERSION}" -c rustfmt -c clippy \
 && chmod -R a+rwX /opt/rustup /opt/cargo

# Chromium only, at the Playwright version of package.json, with its system packages.
# The image has no node_modules (they live in the volume, see gate.mjs), so playwright-core of
# that version is fetched once into a scratch folder to run its installer, then removed.
# It is the same package npm ci puts into the volume (via @playwright/test); a second fetch of
# about 3 MB, no other download. The browser lands in the image, not in the volume, so a new
# lock hash does not download Chromium again.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
RUN npm install --no-save --no-audit --no-fund --prefix /tmp/pw "playwright-core@${PLAYWRIGHT_VERSION}" \
 && /tmp/pw/node_modules/.bin/playwright-core install --with-deps chromium \
 && rm -rf /tmp/pw /root/.npm

ENV PYTHONDONTWRITEBYTECODE=1
WORKDIR /repo
CMD ["sleep", "infinity"]
