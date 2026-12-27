"""Configurable semantic-memory backend for the desktop workbench sidecar.

The module deliberately imports only the Python standard library at import
time.  ``chromadb``, ``fastembed`` and their heavy native dependencies are
imported lazily, so a missing/broken optional install never prevents the
sidecar from starting.  Runtime failures are reported as
``MemoryBackendError`` (or its ``DimensionMismatchError`` subclass); the
caller decides whether to use the SQLite/FTS/hash fallback.

Public API
----------
normalize_config, get_persisted_config, save_persisted_config, redact_config,
config_fingerprint, collection_names, resolve_top_k, normalize_vector and the
``MemoryBackend`` class.  ``ConfigError`` signals invalid configuration;
``MemoryBackendError`` signals an unavailable or failing backend.
"""

from __future__ import annotations

import copy
import hashlib
import json
import math
import os
import re
import sqlite3
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Iterable, Mapping, Sequence

__all__ = [
    "SETTINGS_KEY",
    "DEFAULT_FINGERPRINT",
    "ConfigError",
    "MemoryBackendError",
    "DimensionMismatchError",
    "normalize_config",
    "get_persisted_config",
    "save_persisted_config",
    "redact_config",
    "config_fingerprint",
    "collection_names",
    "resolve_top_k",
    "normalize_vector",
    "MemoryBackend",
]

SETTINGS_KEY = "ai_memory_backend_settings"

_RETRY_ATTEMPTS = 2
_RETRY_DELAY_SECONDS = 0.2
_EMBEDDING_PROVIDERS = frozenset({"fastembed", "openai-compatible"})
_VECTOR_STORE_PROVIDERS = frozenset({"chroma-local", "chroma-http"})
_METRICS = frozenset({"cosine", "l2", "ip"})
_MEMORY_LAYERS = ("project", "version", "session")
_HNSW_FIELDS = ("m", "efConstruction", "efSearch")

_DEFAULTS: dict[str, Any] = {
    "embedding": {
        "provider": "fastembed",
        "model": "BAAI/bge-small-zh-v1.5",
        "dimensions": "auto",
        "normalize": True,
        "endpoint": "",
        "apiKeyEnv": "OPENAI_API_KEY",
        "apiKey": "",
        "headers": {},
        "batchSize": 64,
        "threads": 0,
        "timeoutMs": 30000,
        "maxInputChars": 8000,
    },
    "vectorStore": {
        "provider": "chroma-local",
        "url": "",
        "tenant": "default_tenant",
        "database": "default_database",
        "apiKeyEnv": "CHROMA_API_KEY",
        "apiKey": "",
        "headers": {},
        "collectionPrefix": "workbench",
    },
    "index": {
        "metric": "cosine",
        "hnsw": {"m": 16, "efConstruction": 100, "efSearch": 100},
    },
    "retrieval": {
        "knowledge": {"topK": 4, "candidateK": 20, "minScore": 0.0},
        "memory": {"project": 5, "version": 5, "session": 2},
    },
    "fallback": {"policy": "hash", "strict": False},
}

_ENV_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_HEADER_NAME_RE = re.compile(r"^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$")
_COLLECTION_PREFIX_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$")


class ConfigError(ValueError):
    """The supplied memory-backend configuration is invalid."""


class MemoryBackendError(RuntimeError):
    """The semantic backend could not be initialized or used."""


class DimensionMismatchError(MemoryBackendError, ValueError):
    """Vectors do not have the dimension required by configuration/data."""


class _RequestError(Exception):
    """Internal retryable embedding-request failure."""


# ---------------------------------------------------------------------------
# Configuration: defaults, deep validation, fingerprint and naming
# ---------------------------------------------------------------------------


def _path_join(path: str, key: str) -> str:
    return f"{path}.{key}" if path else key


def _merge_config(raw: Mapping[str, Any], defaults: Mapping[str, Any], path: str) -> dict[str, Any]:
    if not isinstance(raw, Mapping):
        raise ConfigError(f"{path or 'config'} must be an object")
    merged = copy.deepcopy(dict(defaults))
    for key, value in raw.items():
        if not isinstance(key, str) or key not in defaults:
            raise ConfigError(f"Unknown configuration key: {_path_join(path, str(key))}")
        child_path = _path_join(path, key)
        default_value = defaults[key]
        if child_path in ("vectorStore.headers", "embedding.headers"):
            if not isinstance(value, Mapping):
                raise ConfigError(f"{child_path} must be an object of string header names to string values")
            merged[key] = copy.deepcopy(dict(value))
        elif isinstance(default_value, dict):
            merged[key] = _merge_config(value, default_value, child_path)
        else:
            merged[key] = copy.deepcopy(value)
    return merged


def _require_string(
    value: Any,
    path: str,
    *,
    allow_empty: bool = False,
    max_length: int = 512,
) -> str:
    if not isinstance(value, str):
        raise ConfigError(f"{path} must be a string (got {type(value).__name__})")
    text = value.strip()
    if not text and not allow_empty:
        raise ConfigError(f"{path} must not be empty")
    if len(text) > max_length:
        raise ConfigError(f"{path} must be at most {max_length} characters")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in text):
        raise ConfigError(f"{path} must not contain control characters")
    return text


def _require_bool(value: Any, path: str) -> bool:
    if not isinstance(value, bool):
        raise ConfigError(f"{path} must be true or false (got {type(value).__name__})")
    return value


def _require_int(value: Any, path: str, minimum: int, maximum: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise ConfigError(f"{path} must be an integer between {minimum} and {maximum} (got {value!r})")
    if value < minimum or value > maximum:
        raise ConfigError(f"{path} must be between {minimum} and {maximum} (got {value})")
    return int(value)


def _require_float(value: Any, path: str, minimum: float, maximum: float) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ConfigError(f"{path} must be a finite number between {minimum} and {maximum}")
    number = float(value)
    if not math.isfinite(number) or number < minimum or number > maximum:
        raise ConfigError(f"{path} must be a finite number between {minimum} and {maximum} (got {value!r})")
    return number


def _require_choice(value: Any, path: str, choices: frozenset[str]) -> str:
    if not isinstance(value, str):
        raise ConfigError(f"{path} must be one of: {', '.join(sorted(choices))}")
    text = value.strip().lower()
    if text not in choices:
        raise ConfigError(f"{path} must be one of: {', '.join(sorted(choices))} (got {value!r})")
    return text


def _require_env_name(value: Any, path: str) -> str:
    text = _require_string(value, path, allow_empty=True, max_length=128)
    if text and not _ENV_NAME_RE.fullmatch(text):
        raise ConfigError(f"{path} must be an environment variable name (letters, digits, underscore)")
    return text


def _canonical_http_url(value: Any, path: str) -> str:
    text = _require_string(value, path, max_length=2048)
    if any(ch.isspace() for ch in text):
        raise ConfigError(f"{path} must not contain whitespace")
    try:
        parts = urllib.parse.urlsplit(text)
    except ValueError as exc:
        raise ConfigError(f"{path} is not a valid URL: {exc}") from exc
    scheme = parts.scheme.lower()
    if scheme not in ("http", "https"):
        raise ConfigError(f"{path} must start with http:// or https:// (got {parts.scheme or 'no scheme'!r})")
    if parts.username is not None or parts.password is not None:
        raise ConfigError(f"{path} must not contain credentials; use apiKey/apiKeyEnv instead")
    if parts.fragment:
        raise ConfigError(f"{path} must not contain a URL fragment")
    try:
        host = parts.hostname
        port = parts.port
    except ValueError as exc:
        raise ConfigError(f"{path} has an invalid port: {exc}") from exc
    if not host:
        raise ConfigError(f"{path} must include a host name")
    if port is not None and not (1 <= port <= 65535):
        raise ConfigError(f"{path} has an invalid port: {port}")
    host_text = host.lower()
    if ":" in host_text:
        host_text = f"[{host_text}]"
    netloc = host_text + (f":{port}" if port is not None else "")
    return urllib.parse.urlunsplit((scheme, netloc, parts.path or "", parts.query, ""))


def _embeddings_url(endpoint: str) -> str:
    """Resolve an OpenAI-compatible base URL or full /embeddings URL."""
    parts = urllib.parse.urlsplit(endpoint)
    path = (parts.path or "").rstrip("/")
    if not path.endswith("/embeddings"):
        path = f"{path}/embeddings"
    return urllib.parse.urlunsplit((parts.scheme, parts.netloc, path, parts.query, ""))


def _parse_chroma_http_url(url: str) -> tuple[str, int, bool]:
    parts = urllib.parse.urlsplit(url)
    path = parts.path or ""
    if path not in ("", "/"):
        raise ConfigError(
            "vectorStore.url for chroma-http must be the server root without a path; "
            "the installed chromadb.HttpClient does not support a base-path prefix"
        )
    if parts.query or parts.fragment:
        raise ConfigError("vectorStore.url for chroma-http must not include a query string or fragment")
    if not parts.hostname:
        raise ConfigError("vectorStore.url for chroma-http must include a host name")
    ssl = parts.scheme.lower() == "https"
    try:
        port = parts.port
    except ValueError as exc:
        raise ConfigError(f"vectorStore.url has an invalid port: {exc}") from exc
    if port is None:
        port = 443 if ssl else 8000
    host = parts.hostname
    if ":" in host:
        host = f"[{host}]"
    return host, int(port), ssl


def _validate_headers(raw_headers: Any, path: str = "vectorStore.headers") -> dict[str, str]:
    if not isinstance(raw_headers, Mapping):
        raise ConfigError(f"{path} must be an object of string header names to string values")
    if len(raw_headers) > 100:
        raise ConfigError(f"{path} must contain at most 100 headers")
    headers: dict[str, str] = {}
    for key, value in raw_headers.items():
        if not isinstance(key, str):
            raise ConfigError(f"{path} keys must be strings")
        name = key.strip()
        if not name or not _HEADER_NAME_RE.fullmatch(name):
            raise ConfigError(f"{path} contains an invalid header name: {key!r}")
        if not isinstance(value, str):
            raise ConfigError(f"{path}[{name!r}] must be a string")
        if "\r" in value or "\n" in value:
            raise ConfigError(f"{path}[{name!r}] must not contain CR/LF")
        if len(value) > 8192:
            raise ConfigError(f"{path}[{name!r}] is too long")
        headers[name] = value
    return headers


def _validate_embedding(raw: Mapping[str, Any]) -> dict[str, Any]:
    provider = _require_choice(raw["provider"], "embedding.provider", _EMBEDDING_PROVIDERS)
    model = _require_string(raw["model"], "embedding.model", max_length=512)
    dimensions = raw["dimensions"]
    if isinstance(dimensions, str):
        if dimensions.strip().lower() != "auto":
            raise ConfigError("embedding.dimensions must be 'auto' or a positive integer")
        dimensions_value: str | int = "auto"
    else:
        dimensions_value = _require_int(dimensions, "embedding.dimensions", 1, 65536)
    normalize = _require_bool(raw["normalize"], "embedding.normalize")
    endpoint_text = _require_string(raw["endpoint"], "embedding.endpoint", allow_empty=True, max_length=2048)
    endpoint = _canonical_http_url(endpoint_text, "embedding.endpoint") if endpoint_text else ""
    if provider == "openai-compatible" and not endpoint:
        raise ConfigError("embedding.endpoint is required when embedding.provider is 'openai-compatible'")
    api_key_env = _require_env_name(raw["apiKeyEnv"], "embedding.apiKeyEnv")
    api_key = _require_string(raw["apiKey"], "embedding.apiKey", allow_empty=True, max_length=8192)
    headers = _validate_headers(raw["headers"], "embedding.headers")
    batch_size = _require_int(raw["batchSize"], "embedding.batchSize", 1, 2048)
    threads = _require_int(raw["threads"], "embedding.threads", 0, 256)
    timeout_ms = _require_int(raw["timeoutMs"], "embedding.timeoutMs", 100, 600000)
    max_input_chars = _require_int(raw["maxInputChars"], "embedding.maxInputChars", 1, 1_000_000)
    return {
        "provider": provider,
        "model": model,
        "dimensions": dimensions_value,
        "normalize": normalize,
        "endpoint": endpoint,
        "apiKeyEnv": api_key_env,
        "apiKey": api_key,
        "headers": headers,
        "batchSize": batch_size,
        "threads": threads,
        "timeoutMs": timeout_ms,
        "maxInputChars": max_input_chars,
    }


def _validate_vector_store(raw: Mapping[str, Any]) -> dict[str, Any]:
    provider = _require_choice(raw["provider"], "vectorStore.provider", _VECTOR_STORE_PROVIDERS)
    url_text = _require_string(raw["url"], "vectorStore.url", allow_empty=True, max_length=2048)
    url = _canonical_http_url(url_text, "vectorStore.url") if url_text else ""
    if provider == "chroma-http":
        if not url:
            raise ConfigError("vectorStore.url is required when vectorStore.provider is 'chroma-http'")
        _parse_chroma_http_url(url)
    tenant = _require_string(raw["tenant"], "vectorStore.tenant", max_length=255)
    database = _require_string(raw["database"], "vectorStore.database", max_length=255)
    api_key_env = _require_env_name(raw["apiKeyEnv"], "vectorStore.apiKeyEnv")
    api_key = _require_string(raw["apiKey"], "vectorStore.apiKey", allow_empty=True, max_length=8192)
    headers = _validate_headers(raw["headers"], "vectorStore.headers")
    prefix = _require_string(raw["collectionPrefix"], "vectorStore.collectionPrefix", max_length=80)
    if not _COLLECTION_PREFIX_RE.fullmatch(prefix):
        raise ConfigError(
            "vectorStore.collectionPrefix must be 1-80 characters, start with a letter or digit, "
            "and contain only letters, digits, '_' or '-'"
        )
    return {
        "provider": provider,
        "url": url,
        "tenant": tenant,
        "database": database,
        "apiKeyEnv": api_key_env,
        "apiKey": api_key,
        "headers": headers,
        "collectionPrefix": prefix,
    }


def _validate_index(raw: Mapping[str, Any]) -> dict[str, Any]:
    metric = _require_choice(raw["metric"], "index.metric", _METRICS)
    hnsw_raw = raw["hnsw"]
    return {
        "metric": metric,
        "hnsw": {
            "m": _require_int(hnsw_raw["m"], "index.hnsw.m", 2, 128),
            "efConstruction": _require_int(hnsw_raw["efConstruction"], "index.hnsw.efConstruction", 1, 10000),
            "efSearch": _require_int(hnsw_raw["efSearch"], "index.hnsw.efSearch", 1, 10000),
        },
    }


def _validate_retrieval(raw: Mapping[str, Any]) -> dict[str, Any]:
    knowledge = raw["knowledge"]
    memory = raw["memory"]
    return {
        "knowledge": {
            "topK": _require_int(knowledge["topK"], "retrieval.knowledge.topK", 0, 100),
            "candidateK": _require_int(knowledge["candidateK"], "retrieval.knowledge.candidateK", 0, 1000),
            "minScore": _require_float(knowledge["minScore"], "retrieval.knowledge.minScore", 0.0, 1.0),
        },
        "memory": {
            "project": _require_int(memory["project"], "retrieval.memory.project", 0, 100),
            "version": _require_int(memory["version"], "retrieval.memory.version", 0, 100),
            "session": _require_int(memory["session"], "retrieval.memory.session", 0, 100),
        },
    }


def _validate_fallback(raw: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "policy": _require_choice(raw["policy"], "fallback.policy", frozenset({"hash", "off"})),
        "strict": _require_bool(raw["strict"], "fallback.strict"),
    }


def normalize_config(raw: Mapping[str, Any] | None = None) -> dict[str, Any]:
    """Deep-validate *raw* and return a complete config merged over defaults.

    Unknown keys are rejected (including inside nested sections).  Missing
    keys take their default; a supplied nested object is merged, not replaced.
    The returned structure is a fresh copy and is safe to mutate.
    """
    if raw is None:
        raw = {}
    if not isinstance(raw, Mapping):
        raise ConfigError(f"config must be an object (got {type(raw).__name__})")
    merged = _merge_config(raw, _DEFAULTS, "")
    return {
        "embedding": _validate_embedding(merged["embedding"]),
        "vectorStore": _validate_vector_store(merged["vectorStore"]),
        "index": _validate_index(merged["index"]),
        "retrieval": _validate_retrieval(merged["retrieval"]),
        "fallback": _validate_fallback(merged["fallback"]),
    }


def redact_config(config: Mapping[str, Any] | None) -> dict[str, Any]:
    """Return a normalized config with runtime-only API keys blanked."""
    cfg = normalize_config(config)
    cfg["embedding"]["apiKey"] = ""
    cfg["vectorStore"]["apiKey"] = ""
    return cfg


def _effective_index_payload(cfg: Mapping[str, Any]) -> dict[str, Any]:
    emb = cfg["embedding"]
    embedding_payload: dict[str, Any] = {
        "provider": emb["provider"],
        "model": emb["model"],
        "dimensions": emb["dimensions"],
        "normalize": emb["normalize"],
    }
    if emb["provider"] == "openai-compatible":
        # A base URL and its full /embeddings form are the same vector space.
        embedding_payload["endpoint"] = _embeddings_url(emb["endpoint"])
    idx = cfg["index"]
    return {
        "schema": "ai-workbench-memory-index-v1",
        "embedding": embedding_payload,
        "index": {
            "metric": idx["metric"],
            "hnsw": {name: idx["hnsw"][name] for name in _HNSW_FIELDS},
        },
    }


def config_fingerprint(config: Mapping[str, Any] | None = None) -> str:
    """SHA-256 of the effective embedding + vector-index configuration.

    Secrets, headers, vector-store location, batching/timeouts, retrieval and
    fallback settings are deliberately excluded: they do not change vectors or
    index geometry, so they must not fork the collection namespace.
    """
    cfg = normalize_config(config)
    canonical = json.dumps(
        _effective_index_payload(cfg), ensure_ascii=False, sort_keys=True, separators=(",", ":")
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


DEFAULT_FINGERPRINT = config_fingerprint(None)
_DEFAULT_FINGERPRINT = DEFAULT_FINGERPRINT


def collection_names(config: Mapping[str, Any] | None = None) -> tuple[str, str]:
    """Return ``(knowledge_name, memory_name)`` for *config*.

    The legacy names ``workbench_knowledge`` / ``workbench_memory`` are kept
    for the default embedding+index identity (any prefix).  A different
    embedding or index identity gets a stable versioned suffix derived from
    its fingerprint, so incompatible vectors are never mixed.
    """
    cfg = normalize_config(config)
    prefix = cfg["vectorStore"]["collectionPrefix"]
    fingerprint = config_fingerprint(cfg)
    if fingerprint == _DEFAULT_FINGERPRINT:
        return f"{prefix}_knowledge", f"{prefix}_memory"
    suffix = f"v2_{fingerprint[:12]}"
    return f"{prefix}_knowledge_{suffix}", f"{prefix}_memory_{suffix}"


def resolve_top_k(config: Mapping[str, Any] | None, kind: str, layer: str | None = None) -> int:
    """Resolve the retrieval limit for a kind.

    ``kind='knowledge'`` returns ``retrieval.knowledge.topK``.  For
    ``kind='memory'`` a layer (project/version/session) returns that layer's
    cap; omitting the layer returns the total memory budget across layers.
    """
    cfg = normalize_config(config)
    if not isinstance(kind, str):
        raise ValueError("kind must be 'knowledge' or 'memory'")
    key = kind.strip().lower()
    if key == "knowledge":
        return int(cfg["retrieval"]["knowledge"]["topK"])
    if key == "memory":
        if layer is None:
            return int(sum(cfg["retrieval"]["memory"][name] for name in _MEMORY_LAYERS))
        if not isinstance(layer, str) or layer.strip().lower() not in _MEMORY_LAYERS:
            raise ValueError("memory layer must be one of: project, version, session")
        return int(cfg["retrieval"]["memory"][layer.strip().lower()])
    raise ValueError(f"unknown retrieval kind: {kind!r}")


# ---------------------------------------------------------------------------
# Persistence helpers
# ---------------------------------------------------------------------------


def _as_connection(db: Any) -> sqlite3.Connection:
    """Accept a sqlite3 connection (or a Store-like object exposing .db)."""
    if hasattr(db, "execute"):
        return db
    inner = getattr(db, "db", None)
    if inner is not None and hasattr(inner, "execute"):
        return inner
    raise TypeError("db must be a sqlite3.Connection (or expose a .db sqlite3.Connection)")


def _row_value(row: Any) -> Any:
    try:
        return row["value"]
    except (TypeError, IndexError, KeyError):
        return row[0]


def get_persisted_config(db: Any) -> dict[str, Any]:
    """Read and normalize the persisted config, or return defaults.

    Works with both ``sqlite3.Row`` and plain tuple rows.  A missing settings
    table/key, malformed JSON, or an invalid stored config safely yields the
    default config.  Legacy plaintext API keys are never returned.
    """
    connection = _as_connection(db)
    try:
        row = connection.execute(
            "SELECT value FROM settings WHERE key = ?", (SETTINGS_KEY,)
        ).fetchone()
    except sqlite3.OperationalError as exc:
        if "no such table" in str(exc).lower():
            return normalize_config(None)
        raise
    data: Any = None
    if row is not None:
        value = _row_value(row)
        if isinstance(value, (bytes, bytearray)):
            try:
                value = bytes(value).decode("utf-8")
            except UnicodeDecodeError:
                value = None
        if isinstance(value, str):
            if value.strip():
                try:
                    data = json.loads(value)
                except (ValueError, TypeError):
                    data = None
        elif isinstance(value, Mapping):
            data = value
    if not isinstance(data, Mapping):
        return normalize_config(None)
    try:
        cfg = normalize_config(data)
    except ConfigError:
        return normalize_config(None)
    # Runtime-only values must never survive a round trip through the DB.
    cfg["embedding"]["apiKey"] = ""
    cfg["vectorStore"]["apiKey"] = ""
    return cfg


def save_persisted_config(db: Any, raw: Mapping[str, Any] | None) -> dict[str, Any]:
    """Validate and persist a complete config (replacing the previous one).

    The saved config is the supplied config merged over defaults, never a
    merge with the previously persisted value.  Plaintext embedding/vector
    store API keys are replaced with "" before serialization.  Returns the
    normalized, redacted config that was written.
    """
    normalized = normalize_config(raw)
    persisted = redact_config(normalized)
    payload = json.dumps(persisted, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    connection = _as_connection(db)
    try:
        connection.execute(
            "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)"
        )
        connection.execute(
            "INSERT OR REPLACE INTO settings(key, value) VALUES (?, ?)", (SETTINGS_KEY, payload)
        )
        connection.commit()
    except Exception:
        try:
            connection.rollback()
        except Exception:
            pass
        raise
    return copy.deepcopy(persisted)


# ---------------------------------------------------------------------------
# Vector helpers
# ---------------------------------------------------------------------------


def _coerce_floats(values: Any) -> list[float]:
    if isinstance(values, (str, bytes, bytearray, Mapping)):
        raise ValueError("vector must be an iterable of numbers")
    try:
        items = list(values)
    except TypeError as exc:
        raise ValueError("vector must be an iterable of numbers") from exc
    numbers: list[float] = []
    for index, item in enumerate(items):
        if isinstance(item, bool) or isinstance(item, (str, bytes, bytearray)):
            raise ValueError(f"vector element {index} is not a number")
        try:
            number = float(item)
        except (TypeError, ValueError, OverflowError) as exc:
            raise ValueError(f"vector element {index} is not a number") from exc
        if not math.isfinite(number):
            raise ValueError(f"vector element {index} is not finite")
        numbers.append(number)
    return numbers


def normalize_vector(vec: Iterable[float]) -> list[float]:
    """Validate *vec* (finite, non-zero) and return its L2-normalized copy."""
    numbers = _coerce_floats(vec)
    if not numbers:
        raise ValueError("vector must not be empty")
    norm = math.hypot(*numbers)
    if norm == 0.0:
        raise ValueError("vector must be non-zero")
    if not math.isfinite(norm):
        raise ValueError("vector norm is not finite")
    normalized = [value / norm for value in numbers]
    if not all(math.isfinite(value) for value in normalized):
        raise ValueError("normalized vector is not finite")
    return normalized


def _short_error(error: Any, limit: int = 400) -> str:
    text = str(error)
    if not text:
        text = type(error).__name__
    text = " ".join(text.split())
    if len(text) > limit:
        text = text[:limit].rstrip() + "..."
    return text


def _display_url(url: str) -> str:
    parts = urllib.parse.urlsplit(url)
    return urllib.parse.urlunsplit((parts.scheme, parts.netloc, parts.path, "", ""))


# ---------------------------------------------------------------------------
# Embedding provider adapters
# ---------------------------------------------------------------------------


class _FastEmbedAdapter:
    provider = "fastembed"

    def __init__(self, cfg: Mapping[str, Any], cache_dir: Path):
        self.model = str(cfg["model"])
        self.batch_size = int(cfg["batchSize"])
        self.threads = int(cfg["threads"])
        self.cache_dir = str(cache_dir)
        # Match the sidecar's existing environment setup; only a hint.
        os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")
        try:
            from fastembed import TextEmbedding
        except Exception as exc:  # noqa: BLE001 - optional dependency
            raise MemoryBackendError(
                f"FastEmbed is not available; install fastembed or choose another embedding provider: "
                f"{_short_error(exc)}"
            ) from exc
        try:
            self._embedder = TextEmbedding(
                model_name=self.model, cache_dir=self.cache_dir,
                threads=self.threads if self.threads > 0 else None,
            )
        except Exception as exc:  # noqa: BLE001 - missing model/cache/native runtime
            raise MemoryBackendError(
                f"FastEmbed could not load model '{self.model}' using cache '{self.cache_dir}': "
                f"{_short_error(exc)}"
            ) from exc
        dimension: int | None = None
        try:
            raw_dimension = getattr(self._embedder, "embedding_size", None)
            if raw_dimension is not None:
                candidate = int(raw_dimension)
                if candidate > 0:
                    dimension = candidate
        except Exception:  # noqa: BLE001 - optional metadata; first embed resolves it
            dimension = None
        self.dimension = dimension

    def embed(self, texts: Sequence[str]) -> list[Any]:
        try:
            vectors = list(self._embedder.embed(list(texts), batch_size=self.batch_size))
        except MemoryBackendError:
            raise
        except Exception as exc:  # noqa: BLE001
            raise MemoryBackendError(
                f"FastEmbed failed to embed {len(texts)} text(s) with model '{self.model}': "
                f"{_short_error(exc)}"
            ) from exc
        if len(vectors) != len(texts):
            raise MemoryBackendError(
                f"FastEmbed returned {len(vectors)} vector(s) for {len(texts)} text(s) with model '{self.model}'"
            )
        return vectors


class _OpenAIEmbeddingAdapter:
    provider = "openai-compatible"

    def __init__(self, cfg: Mapping[str, Any]):
        self.model = str(cfg["model"])
        self.url = _embeddings_url(str(cfg["endpoint"]))
        self.display_url = _display_url(self.url)
        self.batch_size = int(cfg["batchSize"])
        self.timeout_seconds = float(cfg["timeoutMs"]) / 1000.0
        self.dimensions = int(cfg["dimensions"]) if isinstance(cfg["dimensions"], int) else None
        self.dimension = self.dimensions
        self._runtime_api_key = str(cfg["apiKey"])
        self._api_key_env = str(cfg["apiKeyEnv"])
        self._custom_headers = dict(cfg.get("headers") or {})

    def _api_key(self) -> str:
        key = self._runtime_api_key.strip()
        if not key and self._api_key_env:
            key = os.environ.get(self._api_key_env, "").strip()
        return key

    def _scrub(self, text: str) -> str:
        key = self._api_key()
        if key:
            text = text.replace(key, "***")
        return text

    def embed(self, texts: Sequence[str]) -> list[list[Any]]:
        vectors: list[list[Any]] = []
        for start in range(0, len(texts), self.batch_size):
            batch = list(texts[start:start + self.batch_size])
            vectors.extend(self._request_batch(batch))
        return vectors

    def _request_batch(self, batch: Sequence[str]) -> list[list[Any]]:
        last_error: _RequestError | None = None
        for attempt in range(_RETRY_ATTEMPTS):
            try:
                body = self._post_once(batch)
                return self._extract_vectors(body, len(batch))
            except _RequestError as exc:
                last_error = exc
                if attempt + 1 < _RETRY_ATTEMPTS:
                    time.sleep(_RETRY_DELAY_SECONDS)
        message = self._scrub(str(last_error) if last_error is not None else "unknown error")
        raise MemoryBackendError(
            f"Embedding request to {self.display_url} for model '{self.model}' failed after "
            f"{_RETRY_ATTEMPTS} attempts: {message}"
        )

    def _post_once(self, batch: Sequence[str]) -> dict[str, Any]:
        payload: dict[str, Any] = {"model": self.model, "input": list(batch)}
        if self.dimensions is not None:
            payload["dimensions"] = self.dimensions
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers = {"Content-Type": "application/json", "Accept": "application/json"}
        key = self._api_key()
        uses_key_placeholder = any("{apiKey}" in value for value in self._custom_headers.values())
        for name, value in self._custom_headers.items():
            if "{apiKey}" in value:
                if not key:
                    raise MemoryBackendError(
                        "Embedding custom header uses {apiKey}, but no API key is configured "
                        "(set embedding.apiKey or embedding.apiKeyEnv)"
                    )
                value = value.replace("{apiKey}", key)
            headers[name] = value
        if key and not uses_key_placeholder and not any(name.lower() == "authorization" for name in headers):
            headers["Authorization"] = f"Bearer {key}"
        request = urllib.request.Request(self.url, data=body, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(request, timeout=self.timeout_seconds) as response:
                raw = response.read()
        except urllib.error.HTTPError as exc:
            detail = ""
            try:
                detail = exc.read(2048).decode("utf-8", "replace")
            except Exception:  # noqa: BLE001
                detail = ""
            detail = self._scrub(" ".join(detail.split()))[:300]
            reason = f"HTTP {exc.code} {exc.reason or ''}".strip()
            raise _RequestError(reason + (f": {detail}" if detail else "")) from exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            reason = getattr(exc, "reason", exc)
            raise _RequestError(f"request failed: {self._scrub(_short_error(reason))}") from exc
        except Exception as exc:  # noqa: BLE001
            raise _RequestError(f"request failed: {self._scrub(_short_error(exc))}") from exc
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError) as exc:
            raise _RequestError(f"response was not valid JSON: {_short_error(exc)}") from exc
        if not isinstance(parsed, dict):
            raise _RequestError("response JSON was not an object")
        return parsed

    def _extract_vectors(self, body: Mapping[str, Any], expected_count: int) -> list[list[Any]]:
        error = body.get("error")
        if error:
            if isinstance(error, Mapping):
                detail = error.get("message") or json.dumps(error, ensure_ascii=False)
            else:
                detail = str(error)
            raise _RequestError(f"provider returned an error: {self._scrub(_short_error(detail))}")
        data = body.get("data")
        if not isinstance(data, list):
            raise _RequestError("response JSON is missing a 'data' list")
        if len(data) != expected_count:
            raise _RequestError(
                f"response contained {len(data)} embedding(s) for {expected_count} input(s)"
            )
        indexed = [isinstance(item, Mapping) and "index" in item for item in data]
        if all(indexed):
            indices: list[int] = []
            for item in data:
                index = item.get("index")  # type: ignore[union-attr]
                if isinstance(index, bool) or not isinstance(index, int):
                    raise _RequestError("response data contains a non-integer index")
                indices.append(index)
            if sorted(indices) != list(range(expected_count)):
                raise _RequestError(
                    f"response indices {indices!r} do not match {expected_count} input(s)"
                )
            ordered = sorted(data, key=lambda item: item["index"])
        elif any(indexed):
            raise _RequestError("response data mixes indexed and unindexed entries")
        else:
            ordered = data
        vectors: list[list[Any]] = []
        for position, item in enumerate(ordered):
            if not isinstance(item, Mapping):
                raise _RequestError(f"response data[{position}] is not an object")
            embedding = item.get("embedding")
            if not isinstance(embedding, list):
                raise _RequestError(f"response data[{position}].embedding is not a list")
            vectors.append(embedding)
        return vectors


# ---------------------------------------------------------------------------
# Memory backend
# ---------------------------------------------------------------------------


class MemoryBackend:
    """Lazy semantic embedder + Chroma vector store configured by one object.

    Construction validates configuration and stores paths but does not import
    optional dependencies or touch the network.  ``embed_documents`` /
    ``embed_query`` lazily initialize only the embedding provider; ``client``
    lazily creates only the Chroma client; the collection properties and
    ``status()`` lazily initialize everything.

    The object owns its Chroma client but never closes the supplied SQLite
    connection.  ``close()`` is idempotent; a closed backend cannot be reused.
    """

    def __init__(
        self,
        config: Mapping[str, Any] | None = None,
        db_connection: sqlite3.Connection | None = None,
        db_path: str | os.PathLike[str] | None = None,
        model_cache_dir: str | os.PathLike[str] | None = None,
    ):
        self._config = normalize_config(config)
        self._db_connection = db_connection
        self._db_path: str | None = os.fspath(db_path) if db_path is not None else None
        if model_cache_dir is None or model_cache_dir == "":
            model_path = Path(__file__).resolve().parent / "models"
        else:
            model_path = Path(os.fspath(model_cache_dir)).expanduser()
            try:
                model_path = model_path.resolve()
            except OSError:
                pass
        self._model_cache_dir = model_path
        self._lock = threading.RLock()
        self._embedder: _FastEmbedAdapter | _OpenAIEmbeddingAdapter | None = None
        self._client: Any = None
        self._knowledge_collection: Any = None
        self._memory_collection: Any = None
        self._collections_ready = False
        self._dimension: int | None = None
        self._closed = False
        self._metadata_warning: str | None = None

    # -- read-only introspection -------------------------------------------------

    @property
    def config(self) -> dict[str, Any]:
        """A defensive copy of the normalized config (never mutate internals)."""
        return copy.deepcopy(self._config)

    @property
    def initialized(self) -> bool:
        with self._lock:
            return bool(self._embedder is not None and self._collections_ready)

    @property
    def closed(self) -> bool:
        with self._lock:
            return self._closed

    @property
    def dimension(self) -> int | None:
        with self._lock:
            return self._dimension

    @property
    def fingerprint(self) -> str:
        return config_fingerprint(self._config)

    @property
    def vector_store_path(self) -> Path | None:
        """Local Chroma persistence directory, or None for chroma-http."""
        if self._config["vectorStore"]["provider"] != "chroma-local":
            return None
        return self._local_vector_path()

    def _local_vector_path(self) -> Path:
        raw_path = self._db_path
        if (
            not raw_path
            or raw_path == ":memory:"
            or raw_path.startswith("file::memory:")
            or (raw_path.startswith("file:") and "mode=memory" in raw_path)
        ):
            raise MemoryBackendError(
                "chroma-local requires db_path to be a file-backed SQLite path; "
                "use a real workbench database path or select chroma-http"
            )
        path = Path(raw_path).expanduser()
        try:
            path = path.resolve()
        except OSError:
            path = path.absolute()
        return path.parent / "cache" / "chroma"

    def _check_open_locked(self) -> None:
        if self._closed:
            raise MemoryBackendError("MemoryBackend has been closed")

    # -- lazy initialization ------------------------------------------------------

    def _ensure_embedder_locked(self) -> None:
        self._check_open_locked()
        if self._embedder is not None:
            return
        cfg = self._config["embedding"]
        provider = cfg["provider"]
        try:
            if provider == "fastembed":
                try:
                    self._model_cache_dir.mkdir(parents=True, exist_ok=True)
                except OSError as exc:
                    raise MemoryBackendError(
                        f"Could not create FastEmbed model cache directory '{self._model_cache_dir}': "
                        f"{_short_error(exc)}"
                    ) from exc
                adapter: _FastEmbedAdapter | _OpenAIEmbeddingAdapter = _FastEmbedAdapter(
                    cfg, self._model_cache_dir
                )
            else:
                adapter = _OpenAIEmbeddingAdapter(cfg)
        except MemoryBackendError:
            raise
        except Exception as exc:  # noqa: BLE001 - normalize unexpected provider setup failures
            raise MemoryBackendError(
                f"Could not initialize embedding provider '{provider}' for model '{cfg['model']}': "
                f"{_short_error(exc)}"
            ) from exc

        model_dimension = adapter.dimension
        configured = cfg["dimensions"]
        if provider == "fastembed":
            if isinstance(configured, int) and model_dimension is not None and model_dimension != configured:
                raise DimensionMismatchError(
                    f"Embedding dimension mismatch: FastEmbed model '{cfg['model']}' produces "
                    f"{model_dimension}-dimensional vectors, but embedding.dimensions={configured}. "
                    f"fastembed does not support dimension reduction here; use 'auto' or {model_dimension}."
                )
            expected = (
                model_dimension
                if model_dimension is not None
                else (configured if isinstance(configured, int) else None)
            )
        else:
            expected = configured if isinstance(configured, int) else self._dimension

        if expected is not None:
            if self._dimension is not None and self._dimension != expected:
                raise DimensionMismatchError(
                    f"Embedding dimension mismatch: the configured collection/embedding requires "
                    f"{self._dimension} dimension(s), but provider '{provider}' model '{cfg['model']}' "
                    f"expects/produces {expected}."
                )
            if self._dimension is None:
                self._dimension = expected
        self._embedder = adapter

    def _chroma_headers(self) -> dict[str, str]:
        cfg = self._config["vectorStore"]
        headers: dict[str, str] = {}
        key = str(cfg["apiKey"]).strip()
        if not key and cfg["apiKeyEnv"]:
            key = os.environ.get(cfg["apiKeyEnv"], "").strip()
        uses_key_placeholder = any("{apiKey}" in value for value in cfg["headers"].values())
        for name, value in cfg["headers"].items():
            if "{apiKey}" in value:
                if not key:
                    raise MemoryBackendError(
                        "Chroma custom header uses {apiKey}, but no API key is configured "
                        "(set vectorStore.apiKey or vectorStore.apiKeyEnv)"
                    )
                value = value.replace("{apiKey}", key)
            headers[name] = value
        if key and not uses_key_placeholder and not any(name.lower() == "authorization" for name in headers):
            headers["Authorization"] = f"Bearer {key}"
        return headers

    def _ensure_client_locked(self) -> None:
        self._check_open_locked()
        if self._client is not None:
            return
        store = self._config["vectorStore"]
        provider = store["provider"]
        vector_dir: Path | None = None
        if provider == "chroma-local":
            vector_dir = self._local_vector_path()
        try:
            import chromadb  # type: ignore[import-not-found]
        except Exception as exc:  # noqa: BLE001 - optional dependency/broken native wheel
            raise MemoryBackendError(
                f"chromadb is not available; install chromadb to use semantic memory: {_short_error(exc)}"
            ) from exc
        try:
            if provider == "chroma-local":
                assert vector_dir is not None
                vector_dir.mkdir(parents=True, exist_ok=True)
                client = chromadb.PersistentClient(
                    path=str(vector_dir),
                    settings=chromadb.Settings(anonymized_telemetry=False),
                )
            else:
                host, port, ssl = _parse_chroma_http_url(store["url"])
                client = chromadb.HttpClient(
                    host=host,
                    port=port,
                    ssl=ssl,
                    headers=self._chroma_headers(),
                    tenant=store["tenant"],
                    database=store["database"],
                )
        except MemoryBackendError:
            raise
        except Exception as exc:  # noqa: BLE001
            where = f" at '{vector_dir}'" if vector_dir is not None else f" at '{self._config['vectorStore']['url']}'"
            raise MemoryBackendError(
                f"Could not initialize Chroma vector store ({provider}){where}: {_short_error(exc)}"
            ) from exc
        self._client = client

    # -- Chroma configuration helpers ---------------------------------------------

    @staticmethod
    def collection_configuration(config: Mapping[str, Any] | None) -> dict[str, Any]:
        """Return Chroma's typed collection configuration for *config*."""
        cfg = normalize_config(config)
        hnsw = cfg["index"]["hnsw"]
        return {
            "hnsw": {
                "space": cfg["index"]["metric"],
                "ef_construction": hnsw["efConstruction"],
                "ef_search": hnsw["efSearch"],
                "max_neighbors": hnsw["m"],
            }
        }

    def _collection_metadata(self) -> dict[str, Any]:
        cfg = self._config
        return {
            "workbenchMemorySchema": 2,
            "workbenchFingerprint": config_fingerprint(cfg),
            "embeddingProvider": cfg["embedding"]["provider"],
            "embeddingModel": cfg["embedding"]["model"],
            "embeddingDimension": self._dimension if self._dimension is not None else "auto",
            "embeddingNormalize": bool(cfg["embedding"]["normalize"]),
            "indexMetric": cfg["index"]["metric"],
        }

    def _merged_collection_metadata(self, collection: Any) -> dict[str, Any]:
        current = dict(getattr(collection, "metadata", None) or {})
        # Legacy hnsw:* metadata is superseded by the typed configuration.
        merged = {key: value for key, value in current.items() if not key.startswith("hnsw:")}
        merged.update(self._collection_metadata())
        return merged

    def _write_collection_metadata(self, collection: Any, metadata: Mapping[str, Any]) -> None:
        try:
            collection.modify(metadata=dict(metadata))
        except Exception as exc:  # noqa: BLE001 - metadata upgrade is best effort
            self._metadata_warning = _short_error(exc)

    def _validate_collection_locked(self, collection: Any, kind: str) -> str:
        names = collection_names(self._config)
        name = names[0] if kind == "knowledge" else names[1]
        cfg = self._config
        fingerprint = config_fingerprint(cfg)
        expected_hnsw = self.collection_configuration(cfg)["hnsw"]

        actual_config = getattr(collection, "configuration", None)
        actual_hnsw = actual_config.get("hnsw") if isinstance(actual_config, Mapping) else None
        if not isinstance(actual_hnsw, Mapping):
            raise MemoryBackendError(
                f"Chroma collection '{name}' does not expose an HNSW configuration; "
                f"it is incompatible with this backend"
            )
        for field in ("space", "ef_construction", "ef_search", "max_neighbors"):
            actual = actual_hnsw.get(field)
            if actual != expected_hnsw[field]:
                raise MemoryBackendError(
                    f"Chroma collection '{name}' uses HNSW {field}={actual!r}, but memory backend "
                    f"configuration requires {expected_hnsw[field]!r}. Choose another "
                    f"vectorStore.collectionPrefix (or remove the collection) so differently "
                    f"indexed vectors are not mixed"
                )

        metadata = dict(getattr(collection, "metadata", None) or {})
        stored_fingerprint = metadata.get("workbenchFingerprint")
        if stored_fingerprint in (None, ""):
            is_legacy_name = name in ("workbench_knowledge", "workbench_memory")
            if not (is_legacy_name and fingerprint == _DEFAULT_FINGERPRINT):
                raise MemoryBackendError(
                    f"Chroma collection '{name}' exists without a memory backend fingerprint and "
                    f"is not a legacy workbench collection; choose another collectionPrefix or "
                    f"remove the collection"
                )
        elif str(stored_fingerprint) != fingerprint:
            raise MemoryBackendError(
                f"Chroma collection '{name}' belongs to a different memory backend configuration "
                f"(fingerprint {str(stored_fingerprint)[:12]}..., expected {fingerprint[:12]}...)"
            )

        expected_identity = {
            "embeddingProvider": cfg["embedding"]["provider"],
            "embeddingModel": cfg["embedding"]["model"],
            "embeddingNormalize": cfg["embedding"]["normalize"],
            "indexMetric": cfg["index"]["metric"],
        }
        for key, expected_value in expected_identity.items():
            if key in metadata and metadata[key] != expected_value:
                raise MemoryBackendError(
                    f"Chroma collection '{name}' metadata {key}={metadata[key]!r} does not match "
                    f"the configured value {expected_value!r}; choose another collectionPrefix or "
                    f"remove the collection"
                )

        stored_dimension = metadata.get("embeddingDimension")
        if isinstance(stored_dimension, bool):
            raise MemoryBackendError(
                f"Chroma collection '{name}' has an invalid embeddingDimension metadata value: "
                f"{stored_dimension!r}"
            )
        if isinstance(stored_dimension, int):
            if self._dimension is None:
                # With dimensions='auto' an existing collection is the only
                # durable hint about the provider's real dimension.
                self._dimension = stored_dimension
            elif stored_dimension != self._dimension:
                raise DimensionMismatchError(
                    f"Embedding dimension mismatch: Chroma collection '{name}' stores "
                    f"{stored_dimension}-dimensional vectors, but the configured embedding expects "
                    f"{self._dimension}. Use a new collectionPrefix or the original embedding config"
                )
        elif stored_dimension not in (None, "auto"):
            raise MemoryBackendError(
                f"Chroma collection '{name}' has an invalid embeddingDimension metadata value: "
                f"{stored_dimension!r}"
            )
        return name

    def _ensure_collections_locked(self) -> None:
        self._check_open_locked()
        if self._collections_ready:
            return
        # This is lightweight for openai-compatible (an adapter object only)
        # and discovers the real output dimension for fastembed.
        self._ensure_embedder_locked()
        self._ensure_client_locked()
        names = collection_names(self._config)
        configuration = self.collection_configuration(self._config)
        metadata = self._collection_metadata()
        opened: list[Any] = []
        for kind, name in zip(("knowledge", "memory"), names):
            try:
                collection = self._client.get_or_create_collection(
                    name=name,
                    configuration=copy.deepcopy(configuration),
                    metadata=dict(metadata),
                    embedding_function=None,
                )
            except MemoryBackendError:
                raise
            except Exception as exc:  # noqa: BLE001
                raise MemoryBackendError(
                    f"Could not open or create Chroma collection '{name}': {_short_error(exc)}"
                ) from exc
            self._validate_collection_locked(collection, kind)
            opened.append(collection)

        # Upgrade legacy (old sidecar) collections or an 'auto' dimension now
        # that both collections have been validated and any stored dimension
        # hint has been adopted.  Metadata failure is non-fatal: the collection
        # can still be queried with the verified configuration.
        for collection in opened:
            desired = self._merged_collection_metadata(collection)
            if dict(getattr(collection, "metadata", None) or {}) != desired:
                self._write_collection_metadata(collection, desired)
        self._knowledge_collection, self._memory_collection = opened
        self._collections_ready = True

    def _refresh_dimension_metadata_locked(self) -> None:
        for collection in (self._knowledge_collection, self._memory_collection):
            if collection is None:
                continue
            try:
                desired = self._merged_collection_metadata(collection)
                if dict(getattr(collection, "metadata", None) or {}) != desired:
                    self._write_collection_metadata(collection, desired)
            except Exception:  # noqa: BLE001 - never fail an embedding over metadata
                continue

    def _adopt_dimension_locked(self, dimension: int) -> None:
        if self._dimension is None:
            self._dimension = int(dimension)
            self._refresh_dimension_metadata_locked()
        elif self._dimension != dimension:
            raise DimensionMismatchError(
                f"Embedding dimension mismatch: expected {self._dimension}, got {dimension}"
            )

    # -- vector validation and normalization --------------------------------------

    def _coerce_provider_vector(
        self, raw: Any, expected_dimension: int | None, source: str
    ) -> tuple[list[float], int]:
        cfg = self._config["embedding"]
        try:
            numbers = _coerce_floats(raw)
        except ValueError as exc:
            raise MemoryBackendError(
                f"Embedding provider returned an invalid vector for {source}: {exc}"
            ) from exc
        if not numbers:
            raise MemoryBackendError(f"Embedding provider returned an empty vector for {source}")
        actual = len(numbers)
        if expected_dimension is not None and actual != expected_dimension:
            raise DimensionMismatchError(
                f"Embedding dimension mismatch for {source}: expected {expected_dimension} "
                f"dimension(s) from provider '{cfg['provider']}' model '{cfg['model']}', but got "
                f"{actual}. Vectors are never truncated or padded."
            )
        norm = math.hypot(*numbers)
        if not math.isfinite(norm):
            raise MemoryBackendError(
                f"Embedding provider returned a vector with a non-finite norm for {source}"
            )
        if norm == 0.0:
            raise MemoryBackendError(
                f"Embedding provider returned a zero vector for {source}; refusing to index or query with it"
            )
        if cfg["normalize"]:
            values = [number / norm for number in numbers]
            if not all(math.isfinite(value) for value in values):
                raise MemoryBackendError(
                    f"Embedding provider returned a vector that is not finite after normalization for {source}"
                )
        else:
            values = numbers
        return values, actual

    def _finalize_vectors_locked(self, raw_vectors: Sequence[Any], source: str) -> list[list[float]]:
        expected = self._dimension
        vectors: list[list[float]] = []
        for index, raw in enumerate(raw_vectors):
            values, actual = self._coerce_provider_vector(
                raw, expected, f"{source}[{index}]"
            )
            if expected is None:
                expected = actual
            vectors.append(values)
        if self._dimension is None and expected is not None:
            self._adopt_dimension_locked(expected)
        return vectors

    def _prepare_texts_locked(self, texts: Sequence[Any], label: str) -> list[str]:
        max_chars = self._config["embedding"]["maxInputChars"]
        prepared: list[str] = []
        for index, text in enumerate(texts):
            if not isinstance(text, str):
                raise MemoryBackendError(
                    f"{label}: input at index {index} must be a string (got {type(text).__name__})"
                )
            if len(text) > max_chars:
                text = text[:max_chars]
            if not text.strip():
                raise MemoryBackendError(f"{label}: input at index {index} must not be empty")
            prepared.append(text)
        return prepared

    # -- public lazy properties ----------------------------------------------------

    @property
    def client(self) -> Any:
        """The lazily created Chroma client."""
        with self._lock:
            self._ensure_client_locked()
            return self._client

    @property
    def knowledge_collection(self) -> Any:
        with self._lock:
            self._ensure_collections_locked()
            return self._knowledge_collection

    @property
    def memory_collection(self) -> Any:
        with self._lock:
            self._ensure_collections_locked()
            return self._memory_collection

    # -- public operations ---------------------------------------------------------

    def initialize(self) -> "MemoryBackend":
        """Eagerly initialize embedder, Chroma client and both collections."""
        with self._lock:
            self._check_open_locked()
            self._ensure_embedder_locked()
            self._ensure_collections_locked()
            return self

    def embed_documents(self, texts: Iterable[str]) -> list[list[float]]:
        """Embed texts in configurable batches, preserving input order.

        Each input longer than ``embedding.maxInputChars`` code points is
        truncated before the provider call.  Returned vectors are never
        truncated or padded: a length mismatch raises DimensionMismatchError.
        """
        with self._lock:
            self._check_open_locked()
            if isinstance(texts, (str, bytes, bytearray)):
                raise MemoryBackendError(
                    "embed_documents() expects an iterable of texts, not a single string"
                )
            try:
                items = list(texts)
            except TypeError as exc:
                raise MemoryBackendError("embed_documents() expects an iterable of texts") from exc
            if not items:
                return []
            prepared = self._prepare_texts_locked(items, "embed_documents")
            self._ensure_embedder_locked()
            assert self._embedder is not None
            raw_vectors = self._embedder.embed(prepared)
            if len(raw_vectors) != len(prepared):
                raise MemoryBackendError(
                    f"Embedding provider returned {len(raw_vectors)} vector(s) for {len(prepared)} text(s)"
                )
            return self._finalize_vectors_locked(raw_vectors, "embed_documents")

    def embed(self, texts: Iterable[str]) -> Iterable[list[float]]:
        """Compatibility alias for the frozen sidecar's legacy embedder shape."""
        return iter(self.embed_documents(texts))

    def embed_query(self, text: str) -> list[float]:
        """Embed one query like documents (same truncation/provider/normalization)."""
        with self._lock:
            self._check_open_locked()
            if not isinstance(text, str):
                raise MemoryBackendError(
                    f"embed_query() expects a string (got {type(text).__name__})"
                )
            prepared = self._prepare_texts_locked([text], "embed_query")
            self._ensure_embedder_locked()
            assert self._embedder is not None
            raw_vectors = self._embedder.embed(prepared)
            if len(raw_vectors) != 1:
                raise MemoryBackendError(
                    f"Embedding provider returned {len(raw_vectors)} vector(s) for one query"
                )
            return self._finalize_vectors_locked(raw_vectors, "embed_query")[0]

    def status(self, *, probe: bool = True) -> dict[str, Any]:
        """Return semantic-backend status; never returns a fallback claim.

        ``probe=True`` resolves an unknown 'auto' dimension by embedding a
        short status probe (openai-compatible only).  Count failures do not
        hide the status: accessible counts are still returned.
        """
        with self._lock:
            self._check_open_locked()
            self._ensure_embedder_locked()
            self._ensure_collections_locked()
            if self._dimension is None and probe:
                # openai-compatible + dimensions='auto' with a fresh collection.
                self.embed_query("memory backend status probe")

            cfg = self._config
            embedding = cfg["embedding"]
            index = cfg["index"]
            metric = index["metric"]
            store_provider = cfg["vectorStore"]["provider"]
            store_suffix = "chroma-http" if store_provider == "chroma-http" else "chroma"
            names = collection_names(cfg)
            counts: dict[str, int] = {}
            count_errors: list[str] = []
            for kind, collection in (
                ("knowledge", self._knowledge_collection),
                ("memory", self._memory_collection),
            ):
                try:
                    counts[kind] = int(collection.count())
                except Exception as exc:  # noqa: BLE001 - counts are optional status detail
                    count_errors.append(f"{kind}: {_short_error(exc)}")

            result: dict[str, Any] = {
                "mode": f"semantic-{embedding['provider']}-{store_suffix}",
                "provider": embedding["provider"],
                "model": embedding["model"],
                "dimension": self._dimension,
                "fallback": False,
                # Kept as the historical string form; structured metric/params follow.
                "index": f"chroma-hnsw-{metric}",
                "indexMetric": metric,
                "metric": metric,
                "hnsw": {name: index["hnsw"][name] for name in _HNSW_FIELDS},
                "fingerprint": config_fingerprint(cfg),
                "collections": {"knowledge": names[0], "memory": names[1]},
                "knowledgeCollection": names[0],
                "memoryCollection": names[1],
                "vectorStore": store_provider,
                "normalize": embedding["normalize"],
                "initialized": True,
                "counts": counts,
                "countsComplete": not count_errors,
            }
            if "knowledge" in counts:
                result["knowledgeCount"] = counts["knowledge"]
            if "memory" in counts:
                result["memoryCount"] = counts["memory"]
            if count_errors:
                result["countError"] = "; ".join(count_errors)
            if embedding["provider"] == "fastembed":
                result["modelCacheDir"] = str(self._model_cache_dir)
            if self._metadata_warning:
                result["metadataWarning"] = self._metadata_warning
            return result

    def close(self) -> None:
        """Release this backend's Chroma client; idempotent, never touches SQLite."""
        with self._lock:
            if self._closed:
                return
            self._closed = True
            client = self._client
            self._embedder = None
            self._knowledge_collection = None
            self._memory_collection = None
            self._client = None
            self._collections_ready = False
            self._dimension = None
            if client is None:
                return
            try:
                closer = getattr(client, "close", None)
                if callable(closer):
                    closer()
                else:
                    # Chroma versions before Client.close(): release the shared
                    # system cache as a best-effort fallback.
                    try:
                        from chromadb.api.shared_system_client import SharedSystemClient  # type: ignore

                        SharedSystemClient.clear_system_cache()
                    except Exception:  # noqa: BLE001
                        pass
            except Exception:  # noqa: BLE001 - closing is best effort
                pass

    def __enter__(self) -> "MemoryBackend":
        return self

    def __exit__(self, exc_type: Any, exc: Any, traceback: Any) -> bool:
        self.close()
        return False
