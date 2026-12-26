"""Settings, looked up in this order: environment variables, the .env file
(yours, never committed: passwords go there), settings.env (shared defaults)."""
import os
from pathlib import Path

_files = {}
for _file in ("settings.env", ".env"):
    if Path(_file).exists():
        for _line in Path(_file).read_text(encoding="utf-8").splitlines():
            if "=" in _line and not _line.strip().startswith("#"):
                _name, _value = _line.split("=", 1)
                _files[_name.strip()] = _value.strip()


def setting(name, fallback=None):
    """The setting, or the fallback when it is missing or empty."""
    return os.environ.get(name, _files.get(name)) or fallback


def is_on(name, fallback):
    return setting(name, "1" if fallback else "0").lower() not in ("0", "false", "no")
