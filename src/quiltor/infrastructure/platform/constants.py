"""Stable product identifiers shared by platform adapters."""

APP_NAME = "Quiltor"
APPLICATION_ID = "app.quiltor.desktop"
CREDENTIAL_SERVICE = "app.quiltor.credentials"
#: `process_start` of a process that runs but whose start this one may not read.
PROCESS_START_UNREADABLE = "unreadable"

__all__ = ["APPLICATION_ID", "APP_NAME", "CREDENTIAL_SERVICE", "PROCESS_START_UNREADABLE"]
