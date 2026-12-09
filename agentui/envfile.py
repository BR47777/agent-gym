"""Minimal `.env` loader (no third-party dependency).

Loads `KEY=value` lines from a `.env` file into the process environment without
overriding variables that are already set, so the server can be configured
(`PORT`, `AGENT_GYM_RUNS_FILE`, ...) without exporting shell variables.
"""
from __future__ import annotations

import os
from typing import Iterable, Tuple

_FILES = (".env", "../.env")


def load_env(paths: Iterable[str] = _FILES) -> None:
    for candidate in paths:
        try:
            with open(candidate, "r", encoding="utf-8") as fh:
                lines = fh.read().splitlines()
        except OSError:
            continue
        for raw in lines:
            line = raw.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, _, value = line.partition("=")
            key = key.strip()
            value = value.strip().strip('"').strip("'")
            if key and key not in os.environ:
                os.environ[key] = value
