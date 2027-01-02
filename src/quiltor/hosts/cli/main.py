"""CLI entry point for `pip install quiltor`.

`quiltor` (or `quiltor run`) starts the server exactly like `python3 apps/web/server.py`
does -- this module just adds a friendlier command surface, a persisted config
file (`~/.quiltor/config.env`), and sensible per-user defaults (QUILTOR_HOME),
so running locally never *requires* touching an environment variable by hand.
`quiltor install`/`quiltor config set` cover the normal path; exporting a raw
QUILTOR_* env var is the emergency override, same as it always was.

Environment variables stay the primary configuration mechanism for Docker
deployments (which never go through this module) and remain the top-priority
override locally too: `_load_config` uses `setdefault`, so a real env var
always wins over both the persisted file and the built-in QUILTOR_HOME default.
"""

from __future__ import annotations

import os
from pathlib import Path

import typer

from quiltor import resources
from quiltor.infrastructure.platform.system import force_utf8_streams

force_utf8_streams()

app = typer.Typer(
    name="quiltor",
    help="Local-first writing workshop with a private, on-device assistant.",
    no_args_is_help=False,
    add_completion=False,
)
config_app = typer.Typer(help="Read or write persisted QUILTOR_* settings (~/.quiltor/config.env).")
app.add_typer(config_app, name="config")
usage_app = typer.Typer(help="Usage ledger and Claude engine of this host (operators).")
app.add_typer(usage_app, name="usage")

DEFAULT_HOME = Path.home() / ".quiltor"
CONFIG_PATH = DEFAULT_HOME / "config.env"

# name -> short description, shown by `quiltor config list`/`get`/`set --help`.
KNOWN_KEYS: dict[str, str] = {
    "QUILTOR_OIDC_ISSUER": "Keycloak/OIDC realm issuer URL. Unset = the local identity: one user, no login page.",
    "QUILTOR_OIDC_CLIENT_ID": "OIDC client ID.",
    "QUILTOR_OIDC_CLIENT_SECRET": "OIDC client secret.",
    "QUILTOR_PUBLIC_URL": "Public base URL Quiltor is reachable at (must match the OIDC redirect URI).",
    "QUILTOR_COOKIE_SECURE": "Session cookie Secure flag: auto (default), 0, or 1.",
    "QUILTOR_AI_PROVIDER": (
        "anthropic = the server AI is Claude, over Anthropic's own API at a fixed address; the key "
        "comes from QUILTOR_AI_KEY_FILE only, and QUILTOR_AI_URL and QUILTOR_AI_KEY stay unset. "
        "Needs QUILTOR_AI_MODEL_NAME and a limits file with a price for that model. A hosted "
        "account is asked to agree before its texts go there. Unset = the local or "
        "OpenAI-compatible engine."
    ),
    "QUILTOR_AI_EFFORT": (
        "How hard Claude thinks: low, medium, high, xhigh or max. Default: medium."
    ),
    "QUILTOR_AI_URL": (
        "Inference endpoint: base URL without /v1. Unset = spawn the bundled local runtime. "
        "With QUILTOR_AI_KEY it is an external OpenAI-compatible provider and must be https."
    ),
    "QUILTOR_AI_KEY": (
        "API key of an external OpenAI-compatible provider at QUILTOR_AI_URL. Set = external mode, "
        "no local runtime. Not together with QUILTOR_AI_KEY_FILE."
    ),
    "QUILTOR_AI_KEY_FILE": "File holding that API key, or the Claude key (e.g. a Docker secret).",
    "QUILTOR_AI_MODEL_NAME": "The request's model field, e.g. gpt-4o-mini or claude-sonnet-5-6. Default: local.",
    "QUILTOR_AI_JSON_MODE": (
        "json_object for providers that ignore response_format json_schema; the schema then "
        "goes into the prompt."
    ),
    "QUILTOR_TRUSTED_PROXIES": (
        "Comma-separated IP addresses of the reverse proxies in front of Quiltor. Only their "
        "X-Forwarded-For is believed, to tell clients apart when limiting open logins. "
        "Unset = no per-client login limit."
    ),
    "QUILTOR_PREMIUM_ROLE": "Realm role an OIDC account needs for the AI assistant. Default: premium.",
    "QUILTOR_ASSISTANT_MAX_OPEN_JOBS": "Open AI assistant jobs per OIDC account, 1-100. Default: 3.",
    "QUILTOR_ASSISTANT_LIMITS_FILE": (
        "Hosted instances: JSON file with the limits, blocks and prices of the server engine. "
        "Unset = nothing is limited and calls are recorded at cost 0. Read by `quiltor usage report` too."
    ),
    "QUILTOR_ASSISTANT_RELAY_ANSWER_SECONDS_WEBLLM": (
        "Seconds the browser has to answer one model call on the in-browser AI, 30-3600. "
        "Default: 300."
    ),
    "QUILTOR_ASSISTANT_RELAY_ANSWER_SECONDS_CLOUD": (
        "Seconds the browser has to answer one model call on a cloud provider, 10-600. "
        "Default: 120."
    ),
    "QUILTOR_ASSISTANT_RELAY_JOB_MINUTES": (
        "Minutes one assistant job on the user's own AI may take in all, 1-120. Default: 40 on "
        "the in-browser AI, 20 on a cloud provider."
    ),
    "QUILTOR_ASSISTANT_CLIENT_AI": (
        "Whether assistant jobs may run on the user's own AI (in-browser or cloud engine): 1 or "
        "unset = yes, 0 = no. Default: 1."
    ),
    "QUILTOR_ASSISTANT_CLIENT_JOBS": (
        "How many assistant jobs on the user's own AI run at once on this server, 1-64. Default: 8."
    ),
    "QUILTOR_CSP": ("Content-Security-Policy mode: enforce, report-only or off. Default: enforce."),
    "QUILTOR_CSP_CONNECT_EXTRA": (
        "Extra https:// origins the page may connect to, space-separated, no path, no wildcard "
        "(e.g. a changed model host)."
    ),
    "QUILTOR_OIDC_ALLOW_INSECURE_LOOPBACK": (
        "Set to 1 to accept an http:// loopback OIDC issuer. For local development only."
    ),
    "QUILTOR_OIDC_TRUSTED_ENDPOINT_ORIGINS": (
        "Comma-separated origins the OIDC discovery document may point its endpoints at, "
        "in addition to the issuer's own."
    ),
    "QUILTOR_BACKUP_OIDC_ALLOW_INSECURE_LOOPBACK": (
        "Set to 1 to accept an http:// loopback OIDC issuer for cloud backup sign-in. "
        "For local development only."
    ),
    "QUILTOR_MAX_WORLDS_PER_ACCOUNT": "Hosted instances: worlds one account may own, trash included. Default: 50.",
    "QUILTOR_MAX_WORLD_BYTES_PER_ACCOUNT": (
        "Hosted instances: bytes all worlds of one account may take on disk, backups and history included. "
        "Default: 2 GiB."
    ),
    "QUILTOR_MAX_PERIODIC_BYTES_PER_ACCOUNT": (
        "Hosted instances: bytes the automatic versions of one account may take, beside the limit "
        "above. Default: a quarter of it. 0 turns them off."
    ),
    "QUILTOR_MAX_PREVIEWS_PER_ACCOUNT": (
        "Hosted instances: unchanged example worlds one account may have open at once. Default: 5."
    ),
    "QUILTOR_MAX_PDF_RENDERS": (
        "Hosted instances: book PDFs rendered at once, one per account. Default: 1."
    ),
    "QUILTOR_MIN_FREE_BYTES": (
        "Hosted instances: free disk in bytes below which nothing new is taken; saving goes on. "
        "Default: 512 MiB."
    ),
    "QUILTOR_MAX_HANDLER_THREADS": "Most request-handler threads at once; further connections get 503. Default: 128.",
    "QUILTOR_GRAMMAR_MAX_CONCURRENT": "Grammar checks one account may run at once. Default: 2.",
    "QUILTOR_GRAMMAR_MAX_PER_MINUTE": "Grammar checks one account may start per minute. Default: 30.",
    "QUILTOR_AI_TIMEOUT": "Seconds one chat request to the AI endpoint may take, at least 30.",
    "QUILTOR_PDF_RENDERER": "PDF renderer override, e.g. system_browser to drive an installed Chrome/Edge.",
    "QUILTOR_PDF_SANDBOX": (
        "Set to off to run the PDF export's Chromium without its sandbox, for hosts that grant no "
        "user namespaces. Logs a warning at every start. Default: sandbox on."
    ),
    "QUILTOR_CREDENTIAL_BACKEND": (
        "Where stored credentials live: auto (default), file or memory. file is for containers "
        "and sessions without a keychain."
    ),
    "QUILTOR_AI_MODEL": "Path to a specific model file, overriding the bundled default.",
    "QUILTOR_AI_BINARY": "Path to a specific llama-server/MLX binary, overriding the bundled default.",
    "QUILTOR_AI_RUNTIME": "Force a specific local runtime: llamacpp or mlx.",
    "QUILTOR_AI_DEBUG": "Set to any value to enable verbose assistant-runtime logging.",
    "QUILTOR_BACKUP_URL": "Account-wide cloud backup endpoint. A world may override it; restoring onto a fresh machine starts here.",
    "QUILTOR_BACKUP_TOKEN": (
        "Bearer token for a backup endpoint that hands them out by hand. A Keycloak-protected "
        "endpoint needs none -- you sign in to it once in the browser instead."
    ),
    "QUILTOR_BACKUP_CLIENT_ID": (
        "Public OIDC client this machine signs in to the backup endpoint as (default "
        "quiltor-desktop). Must match the client registered in the endpoint's realm."
    ),
    "QUILTOR_LANGUAGETOOL_URL": (
        "Base URL of a LanguageTool server (e.g. http://languagetool:8010) used instead of a "
        "local install. Needs QUILTOR_LANGUAGETOOL_EXTERNAL_OPT_IN=1, since chapter text is sent there."
    ),
    "QUILTOR_LANGUAGETOOL_EXTERNAL_OPT_IN": (
        "Set to 1 to allow sending chapter text to QUILTOR_LANGUAGETOOL_URL for grammar checks."
    ),
    "QUILTOR_LOG_LEVEL": "Server log level: DEBUG, INFO (default), WARNING or ERROR. Anything else stops the start.",
    "QUILTOR_LOG_FILE": (
        "Also write the server log to this file (rotates at 10 MiB, 5 backups). "
        "Unset = stderr only; the desktop app in window mode defaults to its logs folder."
    ),
    "QUILTOR_HOME": f"Where runtime/model/data files live. Defaults to {DEFAULT_HOME} for the CLI.",
    "QUILTOR_MODELS_DIR": (
        "Existing folder that holds the model files (gguf/*.gguf and mlx/<model>/). "
        "Defaults to QUILTOR_HOME/models. The runtime stays under QUILTOR_HOME."
    ),
    "QUILTOR_DATA_DIR": "Directory for worlds, backups, and manuscripts data. Defaults to QUILTOR_HOME/data.",
    "QUILTOR_HOST": (
        "Bind address for the server (default 127.0.0.1). Anything else stops being a loopback-only "
        "instance, and a non-loopback instance without OIDC demands the master token on every request "
        "(Authorization: Bearer <token> or ?token=<token>) -- see `quiltor run --print-token`."
    ),
}
SECRET_KEYS = {"QUILTOR_OIDC_CLIENT_SECRET", "QUILTOR_BACKUP_TOKEN"}

# QUILTOR_MASTER_TOKEN is deliberately absent from KNOWN_KEYS, and must stay
# absent. config.env is plain text with no mode of its own, while the whole
# point of the local master token is that it is never written to disk: it is
# minted fresh per process and lives only in memory (src/quiltor/modules/identity/service.py's
# LocalIdentity.__init__ explains why). Saving it here would turn a secret that
# dies with its process into a lasting credential sitting in a file -- exactly
# the thing the design goes out of its way to avoid. Supply it as a real
# environment variable when a test or a non-loopback deployment needs a token it
# can predict; do not "add it for completeness".


def _read_config() -> dict[str, str]:
    if not CONFIG_PATH.exists():
        return {}
    values: dict[str, str] = {}
    for line in CONFIG_PATH.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        values[key.strip()] = value.strip()
    return values


def _write_config(values: dict[str, str]) -> None:
    CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
    lines = [f"{key}={value}" for key, value in sorted(values.items())]
    CONFIG_PATH.write_text("\n".join(lines) + ("\n" if lines else ""), encoding="utf-8")


def _load_config() -> None:
    """Apply the persisted config to the environment. Real env vars always win."""
    for key, value in _read_config().items():
        os.environ.setdefault(key, value)
    # Below either of the above: a sensible per-user default so that running
    # via the CLI never *requires* touching an env var locally (data/runtime/
    # models land under ~/.quiltor instead of site-packages). Env vars stay
    # the primary knob for Docker, which never goes through this module.
    os.environ.setdefault("QUILTOR_HOME", str(DEFAULT_HOME))


def _mask(key: str, value: str) -> str:
    if key in SECRET_KEYS and value:
        return "*" * min(len(value), 8)
    return value


def _version() -> str:
    # Mirrors the web host's VERSION lookup without importing that
    # heavy, side-effectful composition root just for this.
    version_file = resources.version_file()
    return version_file.read_text(encoding="utf-8").strip() if version_file.exists() else "dev"


@app.callback(invoke_without_command=True)
def main(
    ctx: typer.Context,
    version: bool = typer.Option(
        False, "--version", "-V", help="Show the Quiltor version and exit."
    ),
) -> None:
    if version:
        typer.echo(_version())
        raise typer.Exit()
    if ctx.invoked_subcommand is None:
        _start_server(8000, False, False)


def _start_server(port: int, no_open: bool, print_token: bool) -> None:
    _load_config()
    os.environ.setdefault("QUILTOR_RUNTIME_HOST", "cli")
    from quiltor.hosts.web import stop_signals

    # A stop signal during the imports and the build is kept for the server (T-615).
    with stop_signals.held():
        from quiltor.hosts.web import server
        from quiltor.infrastructure.pdf import python_package_renderer, warn_if_sandbox_disabled

        application = server.build_web_application(render_pdf=python_package_renderer())
        warn_if_sandbox_disabled(application.observability.logger)
        server.run(port=port, no_open=no_open, print_token=print_token, application=application)


@app.command()
def run(
    port: int = typer.Argument(8000, help="Port to listen on."),
    no_open: bool = typer.Option(False, "--no-open", help="Do not open a browser tab on startup."),
    print_token: bool = typer.Option(
        False,
        "--print-token",
        help="Print this run's local access token in the startup banner. It is new every start, "
        "lives only in memory, and appears nowhere without this flag.",
    ),
) -> None:
    """Start the server (same as `python3 apps/web/server.py`)."""
    _start_server(port, no_open, print_token)


@config_app.command("list")
def config_list() -> None:
    """Show every persisted setting."""
    values = _read_config()
    if not values:
        typer.echo(f"No settings saved yet ({CONFIG_PATH}).")
        raise typer.Exit()
    for key, value in sorted(values.items()):
        typer.echo(f"{key}={_mask(key, value)}")


@config_app.command("path")
def config_path() -> None:
    """Print the path to the config file."""
    typer.echo(str(CONFIG_PATH))


@config_app.command("get")
def config_get(key: str) -> None:
    """Print one saved setting."""
    value = _read_config().get(key)
    if value is None:
        typer.echo(f"{key} is not set.", err=True)
        raise typer.Exit(code=1)
    typer.echo(_mask(key, value))


@config_app.command("set")
def config_set(key: str, value: str) -> None:
    """Save a QUILTOR_* setting, e.g. `quiltor config set QUILTOR_AI_URL http://host:11435`."""
    if key not in KNOWN_KEYS:
        typer.echo(f"Note: {key} isn't a setting Quiltor reads, saving it anyway.", err=True)
    values = _read_config()
    values[key] = value
    _write_config(values)
    typer.echo(f"Saved {key} to {CONFIG_PATH}.")


@config_app.command("unset")
def config_unset(key: str) -> None:
    """Remove a saved setting."""
    values = _read_config()
    if key not in values:
        typer.echo(f"{key} is not set.", err=True)
        raise typer.Exit(code=1)
    del values[key]
    _write_config(values)
    typer.echo(f"Removed {key}.")


@app.command()
def install() -> None:
    """Guided setup for login, German writing tools, and the local AI assistant."""
    _load_config()  # so QUILTOR_HOME is set before _install_llm_step imports the installer
    _install_keycloak_step()
    typer.echo()
    _install_writing_assistance_step()
    typer.echo()
    _install_llm_step()


def _install_keycloak_step() -> None:
    current = _read_config()
    if not typer.confirm("Set up multi-user mode with Keycloak sign-in?", default=False):
        typer.echo(
            "Skipped — Quiltor uses the local identity: one user, no sign-in, "
            "with authentication through the loopback connection. "
            "Remote access requires the token from `quiltor run --print-token`."
        )
        return
    issuer = typer.prompt(
        "Realm issuer URL (QUILTOR_OIDC_ISSUER)",
        default=current.get("QUILTOR_OIDC_ISSUER", ""),
        show_default=False,
    )
    client_id = typer.prompt(
        "Client ID (QUILTOR_OIDC_CLIENT_ID)",
        default=current.get("QUILTOR_OIDC_CLIENT_ID", ""),
        show_default=False,
    )
    client_secret = typer.prompt(
        "Client secret (QUILTOR_OIDC_CLIENT_SECRET)",
        default=current.get("QUILTOR_OIDC_CLIENT_SECRET", ""),
        show_default=False,
        hide_input=True,
    )
    public_url = typer.prompt(
        "Public base URL, e.g. https://quiltor.example.com (QUILTOR_PUBLIC_URL)",
        default=current.get("QUILTOR_PUBLIC_URL", ""),
        show_default=False,
    )
    cookie_secure = typer.prompt(
        "Cookie secure flag: auto/0/1 (QUILTOR_COOKIE_SECURE)",
        default=current.get("QUILTOR_COOKIE_SECURE", "auto"),
    )
    values = dict(current)
    values.update(
        {
            "QUILTOR_OIDC_ISSUER": issuer.strip(),
            "QUILTOR_OIDC_CLIENT_ID": client_id.strip(),
            "QUILTOR_OIDC_CLIENT_SECRET": client_secret.strip(),
            "QUILTOR_PUBLIC_URL": public_url.strip(),
            "QUILTOR_COOKIE_SECURE": cookie_secure.strip(),
        }
    )
    _write_config(values)
    typer.echo("Saved — Keycloak sign-in is enabled on the next `quiltor run`.")


def _install_llm_step() -> None:
    if not typer.confirm(
        "Set up the local AI assistant (downloads runtime and model, ~2.5 GB)?", default=True
    ):
        typer.echo(
            "Skipped. Connect an existing runtime with `quiltor config set QUILTOR_AI_URL <url>`, "
            "or run `quiltor install` again later."
        )
        return
    from quiltor.bootstrap import (
        build_assistant_installation,
        build_feature_availability,
    )
    from quiltor.infrastructure.platform.runtime_target import ProcessRole

    installation = build_assistant_installation(
        build_feature_availability(process_role=ProcessRole.CLI)
    )
    try:
        installation.install_selected("auto")
    except (SystemExit, Exception) as exc:  # noqa: BLE001 - setup failures of any kind end in a message, not a traceback
        # Also catches network/subprocess failures the installer surfaces as
        # SystemExit (e.g. an unsupported platform).
        typer.echo(f"! Setup failed: {exc}", err=True)
        typer.echo("Quiltor will run without the assistant. Retry with: quiltor install")


def _install_writing_assistance_step() -> None:
    if not typer.confirm(
        "Set up German writing tools (dictionary, synonyms, translation, and LanguageTool)?",
        default=True,
    ):
        typer.echo(
            "Skipped. Browser spellchecking remains available. Retry later with: quiltor install"
        )
        return
    from quiltor.bootstrap import (
        build_feature_availability,
        build_writing_assistance_service,
    )
    from quiltor.infrastructure.platform.runtime_target import ProcessRole
    from quiltor.modules.writing_assistance.errors import DataNotPublished

    home = Path(os.environ["QUILTOR_HOME"])
    data_dir = Path(os.environ.get("QUILTOR_DATA_DIR", str(home / "data"))).expanduser().resolve()
    service = build_writing_assistance_service(
        data_dir,
        build_feature_availability(process_role=ProcessRole.CLI),
    )
    try:
        status = service.status()
        if status["installed"]:
            typer.echo("✓ Dictionary, synonyms, and translations are already installed.")
        else:
            try:
                result = service.install()
                typer.echo(
                    f"✓ German reference data installed ({result['entries']} starter entries)."
                )
            except DataNotPublished:
                # Not a failure of this installation: the release ships without the
                # data, so setup goes on with LanguageTool and exits 0 as before.
                typer.echo("Writing data is not published yet; it follows with a later update.")
        grammar = service.status()["grammar"]
        if grammar["available"]:
            typer.echo(f"✓ LanguageTool {grammar['version']} is already ready.")
        else:
            typer.echo(f"Downloading and setting up LanguageTool {grammar['version']} locally …")
            installed = service.install_grammar()
            typer.echo(f"✓ LanguageTool {installed['version']} installed.")
    except (SystemExit, Exception) as exc:  # noqa: BLE001 - setup failures of any kind end in a message, not a traceback
        typer.echo(f"! Writing tools setup failed: {exc}", err=True)
        typer.echo("Quiltor will continue with browser spellchecking. Retry with: quiltor install")
    finally:
        service.close()


@usage_app.command("report")
def usage_report(
    data: str | None = typer.Option(
        None, "--data", help="Data folder that holds assistant-usage.sqlite3."
    ),
    limits: str | None = typer.Option(
        None, "--limits", help="Limits file; default: QUILTOR_ASSISTANT_LIMITS_FILE."
    ),
    top: int = typer.Option(10, "--top", help="How many users to list."),
) -> None:
    """Top users, today and the running period per model; accounts above 50 % of the month."""
    _load_config()
    from quiltor.hosts.cli.usage_report import run as run_usage_report

    argv = ["--top", str(top)]
    if data:
        argv += ["--data", data]
    if limits:
        argv += ["--limits", limits]
    raise typer.Exit(code=run_usage_report(argv))


@usage_app.command("probe")
def usage_probe() -> None:
    """One small real call to Claude: model, token classes and cost; the provider bills it."""
    _load_config()
    from quiltor.hosts.cli.usage_probe import run as run_usage_probe

    raise typer.Exit(code=run_usage_probe([]))


def main_entry() -> None:
    app()


if __name__ == "__main__":
    main_entry()
