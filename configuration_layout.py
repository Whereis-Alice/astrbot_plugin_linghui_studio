"""AstrBot grouped plugin schemas with a flat runtime configuration view."""

from __future__ import annotations

import copy
import json
from collections.abc import Iterator, Mapping, MutableMapping
import os
from pathlib import Path
import tempfile
from typing import Any


def flatten_schema(schema: Mapping[str, Any]) -> dict[str, dict[str, Any]]:
    """Return leaf config definitions from top-level collapsible object groups."""
    result: dict[str, dict[str, Any]] = {}
    for key, definition in schema.items():
        if not isinstance(definition, Mapping):
            continue
        if definition.get("type") == "object" and isinstance(definition.get("items"), Mapping):
            for child_key, child_definition in definition["items"].items():
                if isinstance(child_definition, Mapping):
                    result[child_key] = dict(child_definition)
        else:
            result[key] = dict(definition)
    return result


def field_groups(schema: Mapping[str, Any]) -> dict[str, str]:
    """Map flat runtime field names to the object group that stores them."""
    result: dict[str, str] = {}
    for group_key, definition in schema.items():
        if not isinstance(definition, Mapping) or definition.get("type") != "object":
            continue
        items = definition.get("items")
        if not isinstance(items, Mapping):
            continue
        for field_key in items:
            result[str(field_key)] = str(group_key)
    return result


def flatten_grouped_config(
    config: Mapping[str, Any], schema: Mapping[str, Any]
) -> dict[str, Any]:
    """Flatten known object groups while retaining unknown values for validation."""
    group_keys = {
        str(key)
        for key, definition in schema.items()
        if isinstance(definition, Mapping)
        and definition.get("type") == "object"
        and isinstance(definition.get("items"), Mapping)
    }
    result: dict[str, Any] = {}
    for key, value in config.items():
        key = str(key)
        if key not in group_keys:
            result[key] = value
            continue
        definition = schema[key]
        items = definition["items"]
        if not isinstance(value, Mapping):
            result[key] = value
            continue
        for child_key, child_value in value.items():
            child_key = str(child_key)
            if child_key in items:
                result[child_key] = child_value
            else:
                result[f"{key}.{child_key}"] = child_value
    return result


def snapshot_native_flat_config(
    config_path: str | Path, schema_path: str | Path
) -> dict[str, Any]:
    """Capture the previous flat native config before AstrBot applies a new schema."""
    try:
        config = json.loads(Path(config_path).read_text(encoding="utf-8-sig"))
        schema = json.loads(Path(schema_path).read_text(encoding="utf-8-sig"))
    except (OSError, TypeError, ValueError, json.JSONDecodeError):
        return {}
    if not isinstance(config, Mapping) or not isinstance(schema, Mapping):
        return {}

    group_keys = {
        str(key)
        for key, definition in schema.items()
        if isinstance(definition, Mapping)
        and definition.get("type") == "object"
        and isinstance(definition.get("items"), Mapping)
    }
    # A grouped file has already completed migration. Never replay an old
    # snapshot over later changes on hot reload.
    if any(key in config for key in group_keys):
        return {}
    return {
        key: config[key]
        for key in flatten_schema(schema)
        if key in config
    }


def migrate_native_flat_config(
    config_path: str | Path, schema_path: str | Path
) -> bool:
    """Atomically move legacy flat fields into schema object groups in place.

    This runs when AstrBot imports the plugin module, before AstrBot constructs
    ``AstrBotConfig`` and removes unknown flat keys. No backup is retained.
    """
    config_path = Path(config_path)
    try:
        config = json.loads(config_path.read_text(encoding="utf-8-sig"))
        schema = json.loads(Path(schema_path).read_text(encoding="utf-8-sig"))
    except (OSError, TypeError, ValueError, json.JSONDecodeError):
        return False
    if not isinstance(config, Mapping) or not isinstance(schema, Mapping):
        return False

    groups = field_groups(schema)
    group_keys = {
        str(key)
        for key, definition in schema.items()
        if isinstance(definition, Mapping)
        and definition.get("type") == "object"
        and isinstance(definition.get("items"), Mapping)
    }
    has_flat_fields = any(key in config for key in groups)
    if not has_flat_fields:
        return False

    grouped: dict[str, Any] = {}
    for group_key, definition in schema.items():
        if str(group_key) not in group_keys:
            continue
        items = definition["items"]
        existing = config.get(group_key)
        values = dict(existing) if isinstance(existing, Mapping) else {}
        for key in items:
            if key in config and key not in values:
                values[key] = config[key]
        if values:
            grouped[str(group_key)] = values
    for key, value in config.items():
        if key not in groups and key not in group_keys:
            grouped[str(key)] = value

    config_path.parent.mkdir(parents=True, exist_ok=True)
    temporary_path = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8-sig",
            newline="",
            dir=config_path.parent,
            prefix=f".{config_path.name}.",
            suffix=".tmp",
            delete=False,
        ) as temporary:
            temporary_path = Path(temporary.name)
            json.dump(grouped, temporary, ensure_ascii=False, indent=2)
            temporary.flush()
            os.fsync(temporary.fileno())
        os.replace(temporary_path, config_path)
    except Exception:
        if temporary_path is not None:
            try:
                temporary_path.unlink(missing_ok=True)
            except OSError:
                pass
        raise
    return True


class FlatConfigView(MutableMapping[str, Any]):
    """Expose grouped AstrBot storage as the plugin's historical flat mapping."""

    def __init__(self, config: MutableMapping[str, Any], schema: Mapping[str, Any]):
        self._config = config
        self._groups = field_groups(schema)
        self._group_keys = {
            str(key)
            for key, definition in schema.items()
            if isinstance(definition, Mapping)
            and definition.get("type") == "object"
            and isinstance(definition.get("items"), Mapping)
        }

    @property
    def config_path(self) -> Any:
        return getattr(self._config, "config_path", None)

    def __getitem__(self, key: str) -> Any:
        if key in self._group_keys:
            raise KeyError(key)
        group = self._groups.get(key)
        if group is not None:
            values = self._config.get(group)
            if isinstance(values, Mapping) and key in values:
                return values[key]
        # Support plain mappings in unit tests and a not-yet-migrated config.
        if key in self._config:
            return self._config[key]
        raise KeyError(key)

    def __setitem__(self, key: str, value: Any) -> None:
        if key in self._group_keys:
            raise KeyError(f"{key} is an internal config group")
        group = self._groups.get(key)
        if group is None:
            self._config[key] = value
            return
        values = self._config.get(group)
        if not isinstance(values, MutableMapping):
            values = {}
            self._config[group] = values
        values[key] = value

    def __delitem__(self, key: str) -> None:
        if key in self._group_keys:
            raise KeyError(key)
        group = self._groups.get(key)
        if group is not None:
            values = self._config.get(group)
            if isinstance(values, MutableMapping) and key in values:
                del values[key]
                return
        if key in self._config:
            del self._config[key]
            return
        raise KeyError(key)

    def __iter__(self) -> Iterator[str]:
        for key, group in self._groups.items():
            values = self._config.get(group)
            if isinstance(values, Mapping) and key in values:
                yield key
            elif key in self._config:
                yield key
        for key in self._config:
            if key not in self._group_keys and key not in self._groups:
                yield key

    def __len__(self) -> int:
        return sum(1 for _ in self)

    def __deepcopy__(self, memo: dict[int, Any]) -> dict[str, Any]:
        return copy.deepcopy(dict(self), memo)

    def copy(self) -> dict[str, Any]:
        return dict(self)

    def save_config(self, *args: Any, **kwargs: Any) -> Any:
        saver = getattr(self._config, "save_config", None)
        if callable(saver):
            return saver(*args, **kwargs)
        saver = getattr(self._config, "save", None)
        if callable(saver):
            return saver(*args, **kwargs)
        raise AttributeError("underlying AstrBot config has no save method")

    def __getattr__(self, name: str) -> Any:
        if name.startswith("_"):
            raise AttributeError(name)
        return getattr(self._config, name)
