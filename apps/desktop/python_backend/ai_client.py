"""Python port of the OpenAI-compatible model client used by the Agent runtime.

Uses only the standard library so the sidecar can run without extra packages.
"""
import json
import time
import urllib.error
import urllib.request

class RequestCancelled(Exception):
    """Raised when the caller asks to stop an in-progress stream."""


def _config(config):
    return config or {}


def chat_endpoint(base_url):
    return str(base_url or "").rstrip("/") + "/chat/completions"


def to_openai_messages(messages):
    output = []
    for message in messages or []:
        role = message.get("role")
        if role == "tool":
            output.append({"role": "tool", "tool_call_id": message.get("toolCallId"), "content": message.get("content", "")})
        elif role == "assistant" and message.get("toolCalls"):
            output.append({
                "role": "assistant", "content": message.get("content") or None,
                "tool_calls": [{
                    "id": call.get("id", ""), "type": "function",
                    "function": {"name": call.get("name", ""), "arguments": json.dumps(call.get("arguments") or {}, ensure_ascii=False)}
                } for call in message["toolCalls"]]
            })
        else:
            output.append({"role": role, "content": message.get("content", "")})
    return output


def to_openai_tools(tools):
    return [{
        "type": "function",
        "function": {"name": tool.get("name", ""), "description": tool.get("description", ""), "parameters": tool.get("parameters") or {}}
    } for tool in tools or []]


def parse_arguments(value):
    if not value:
        return {}
    try:
        parsed = json.loads(value)
        return parsed if isinstance(parsed, dict) else {}
    except Exception:
        return {}


def rough_tokens(text):
    return max(1, (len(text or "") + 3) // 4)


def normalize_usage(raw, input_messages, output):
    raw = raw or {}
    prompt_tokens = raw.get("prompt_tokens")
    if prompt_tokens is None:
        serialized = input_messages if isinstance(input_messages, str) else json.dumps(input_messages, ensure_ascii=False, separators=(",", ":"))
        prompt_tokens = rough_tokens(serialized)
    completion_tokens = raw.get("completion_tokens")
    if completion_tokens is None:
        completion_tokens = rough_tokens(output)
    cached_tokens = 0
    cache_reported = False
    if isinstance(raw.get("prompt_cache_hit_tokens"), (int, float)):
        cached_tokens = max(0, raw["prompt_cache_hit_tokens"])
        cache_reported = True
    elif isinstance((raw.get("prompt_tokens_details") or {}).get("cached_tokens"), (int, float)):
        cached_tokens = max(0, raw["prompt_tokens_details"]["cached_tokens"])
        cache_reported = True
    elif isinstance(raw.get("prompt_cache_miss_tokens"), (int, float)) and isinstance(raw.get("prompt_tokens"), (int, float)):
        cached_tokens = max(0, prompt_tokens - raw["prompt_cache_miss_tokens"])
        cache_reported = True
    total_tokens = raw.get("total_tokens")
    if not isinstance(total_tokens, (int, float)):
        total_tokens = prompt_tokens + completion_tokens
    return {
        "promptTokens": prompt_tokens, "completionTokens": completion_tokens,
        "totalTokens": total_tokens,
        "estimatedCost": 0,
        "cachedPromptTokens": min(prompt_tokens, cached_tokens) if cache_reported else 0,
        "cacheWriteTokens": 0, "cacheReported": cache_reported
    }


def estimate_usage_cost(usage, config):
    input_rate = config.get("inputPricePer1M") or 0
    if config.get("cacheHitInputPricePer1M") is None:
        cache_hit_rate = input_rate
    else:
        cache_hit_rate = config.get("cacheHitInputPricePer1M") or 0
    if config.get("cacheWriteInputPricePer1M") is None:
        cache_write_rate = input_rate
    else:
        cache_write_rate = config.get("cacheWriteInputPricePer1M") or 0
    output_rate = config.get("outputPricePer1M") or 0
    prompt_tokens = max(0, usage.get("promptTokens") or 0)
    cache_read = min(prompt_tokens, max(0, usage.get("cachedPromptTokens") or 0))
    cache_write = min(prompt_tokens - cache_read, max(0, usage.get("cacheWriteTokens") or 0))
    uncached = prompt_tokens - cache_read - cache_write
    value = (uncached * input_rate + cache_read * cache_hit_rate + cache_write * cache_write_rate
             + max(0, usage.get("completionTokens") or 0) * output_rate) / 1_000_000
    return float(f"{value:.6f}")


def _headers(api_key):
    headers = {"Content-Type": "application/json"}
    if api_key:
        headers["Authorization"] = "Bearer " + api_key
    return headers


def _body(config, messages, tools, stream, max_tokens=None):
    body = {"model": config.get("model", ""), "temperature": 0.2, "stream": stream}
    if stream and config.get("provider") not in ("demo", "ollama"):
        body["stream_options"] = {"include_usage": True}
    if max_tokens:
        body["max_tokens"] = max_tokens
    body["messages"] = to_openai_messages(messages)
    if tools:
        body["tools"] = to_openai_tools(tools)
        body["tool_choice"] = "auto"
    return body


def _open(url, data, headers, timeout_ms, method="POST"):
    timeout = (timeout_ms or 120_000) / 1000.0
    request = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        return urllib.request.urlopen(request, timeout=timeout)
    except urllib.error.HTTPError as exc:
        try:
            body = exc.read().decode("utf-8", errors="replace")
        except Exception:
            body = ""
        raise RuntimeError(f"模型请求失败（{exc.code}）：{body[:180]}") from None
    except urllib.error.URLError as exc:
        raise RuntimeError(str(getattr(exc, "reason", exc))) from None


def stream_chat_completion(config, api_key, messages, tools, options=None):
    options = options or {}
    on_token = options.get("onToken")
    should_stop = options.get("shouldStop")
    body = _body(config, messages, tools, True)
    data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    content_parts = []
    finish_reason = None
    usage = None
    accumulator = {}
    with _open(chat_endpoint(config.get("baseUrl", "")), data, _headers(api_key),
               options.get("timeoutMs"), "POST") as response:
        while True:
            if should_stop and should_stop():
                raise RequestCancelled("已取消请求")
            raw_line = response.readline()
            if not raw_line:
                break
            if should_stop and should_stop():
                raise RequestCancelled("已取消请求")
            line = raw_line.decode("utf-8", errors="replace").strip()
            if not line.startswith("data:"):
                continue
            payload = line[5:].strip()
            if not payload or payload == "[DONE]":
                continue
            try:
                chunk = json.loads(payload)
            except Exception:
                continue
            if chunk.get("usage"):
                usage = chunk["usage"]
            choices = chunk.get("choices") or []
            choice = choices[0] if choices else None
            if not choice:
                continue
            if choice.get("finish_reason"):
                finish_reason = choice["finish_reason"]
            delta = choice.get("delta") or {}
            if delta.get("content"):
                content_parts.append(delta["content"])
                if on_token:
                    on_token(delta["content"])
            for tool_delta in delta.get("tool_calls") or []:
                index = tool_delta.get("index", len(accumulator))
                current = accumulator.setdefault(index, {
                    "id": f"tool-{int(time.time() * 1000)}-{index}", "name": "", "arguments": ""
                })
                if tool_delta.get("id"):
                    current["id"] = tool_delta["id"]
                function = tool_delta.get("function") or {}
                if function.get("name"):
                    current["name"] += function["name"]
                if function.get("arguments"):
                    current["arguments"] += function["arguments"]
    content = "".join(content_parts)
    tool_calls = [{
        "id": item["id"], "name": item["name"], "arguments": parse_arguments(item["arguments"])
    } for item in accumulator.values() if item["name"]]
    normalized_usage = normalize_usage(usage, messages, content)
    return {"content": content.strip(), "toolCalls": tool_calls, "usage": normalized_usage,
            "finishReason": finish_reason}


def chat_completion(config, api_key, messages, tools, options=None):
    options = options or {}
    body = _body(config, messages, tools, False, options.get("maxTokens"))
    data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    with _open(chat_endpoint(config.get("baseUrl", "")), data, _headers(api_key),
               options.get("timeoutMs"), "POST") as response:
        raw_text = response.read().decode("utf-8", errors="replace")
    parsed = json.loads(raw_text)
    choice = (parsed.get("choices") or [{}])[0]
    message = choice.get("message") or {}
    content = (message.get("content") or "").strip()
    tool_calls = []
    for index, call in enumerate(message.get("tool_calls") or []):
        function = call.get("function") or {}
        name = function.get("name") or ""
        if not name:
            continue
        tool_calls.append({
            "id": call.get("id") or f"tool-{int(time.time() * 1000)}-{index}",
            "name": name, "arguments": parse_arguments(function.get("arguments"))
        })
    usage = normalize_usage(parsed.get("usage"), messages, content)
    return {"content": content, "toolCalls": tool_calls, "usage": usage,
            "finishReason": choice.get("finish_reason")}


def list_models(config, api_key):
    if config.get("provider") == "demo":
        return ["demo"]
    base = str(config.get("baseUrl") or "").rstrip("/")
    if config.get("provider") == "ollama":
        candidates = [base + "/api/tags", base + "/models"]
    else:
        candidates = [base + "/models", base + "/v1/models"]
    headers = {}
    if api_key:
        headers["Authorization"] = "Bearer " + api_key
    last_error = ""
    for endpoint in candidates:
        try:
            with _open(endpoint, None, headers, 15_000, "GET") as response:
                parsed = json.loads(response.read().decode("utf-8", errors="replace"))
            items = parsed.get("data") or parsed.get("models") or []
            models = []
            for item in items:
                if not isinstance(item, dict):
                    continue
                name = item.get("id") or item.get("name") or item.get("model") or ""
                if name:
                    models.append(str(name))
            if models:
                return models
        except Exception as exc:
            last_error = str(exc)
    raise RuntimeError(last_error or "没有获取到模型列表")


def test_model_connection(config, api_key):
    if config.get("provider") == "demo":
        return {"ok": True, "models": ["demo"], "latencyMs": 0}
    start = time.time()
    try:
        models = list_models(config, api_key)
        return {"ok": True, "models": models, "latencyMs": int((time.time() - start) * 1000)}
    except Exception as exc:
        return {"ok": False, "models": [], "latencyMs": int((time.time() - start) * 1000), "error": str(exc)}
