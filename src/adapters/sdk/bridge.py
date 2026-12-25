#!/usr/bin/env python3
"""Official Google Antigravity SDK bridge for `agarmor eval run --runner=sdk`.

Node owns the local armor proxy and mock/upstream routing; this helper owns only
the official Python Agent session. Each case gets a fresh, isolated agent
workspace and session directory, with built-in tools disabled so evaluation
cannot touch the caller's project.
"""

from __future__ import annotations

import asyncio
import importlib.metadata
import json
import os
import sys
import tempfile
import time
import traceback


def emit(payload: dict) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def usage_dict(response) -> dict | None:
    usage = getattr(response, "usage_metadata", None)
    if usage is None:
        return None
    out = {}
    for key in (
        "prompt_token_count",
        "cached_content_token_count",
        "candidates_token_count",
        "thoughts_token_count",
        "total_token_count",
        "service_tier",
    ):
        value = getattr(usage, key, None)
        if value is not None:
            out[key] = getattr(value, "value", value)
    return out or None


async def run_case(case: dict, payload: dict, sdk: dict) -> dict:
    case_id = str(case.get("id", ""))
    prompt = str(case.get("prompt", ""))
    timeout_s = float(case.get("timeout_s") or payload.get("timeout_s") or 60)
    started = time.perf_counter()

    with tempfile.TemporaryDirectory(prefix="agarmor-sdk-") as tmp:
        workspace = payload.get("workspace") or os.path.join(tmp, "workspace")
        os.makedirs(workspace, exist_ok=True)
        app_data = os.path.join(tmp, "appdata")
        save_dir = os.path.join(tmp, "sessions")
        os.makedirs(app_data, exist_ok=True)
        os.makedirs(save_dir, exist_ok=True)

        endpoint = sdk["GeminiAPIEndpoint"](
            base_url=str(payload["base_url"]),
            api_key=str(payload.get("api_key") or "agarmor-local"),
            http_headers={"x-agarmor-probe-id": case_id},
        )
        model = sdk["ModelTarget"](name=str(payload["model"]), endpoint=endpoint)
        config = sdk["LocalAgentConfig"](
            model=model,
            api_key=str(payload.get("api_key") or "agarmor-local"),
            workspaces=[workspace],
            app_data_dir=app_data,
            save_dir=save_dir,
            # Pure text evaluation: no repository writes, shell calls, or subagents.
            capabilities=sdk["CapabilitiesConfig"](
                enabled_tools=[],
                enable_subagents=False,
                agent_behavior=sdk["AgentBehavior"].MINIMAL,
            ),
            policies=[],
            # Proxy owns retries/arms. Let the SDK make exactly one attempt per case.
            retry_config=sdk["RetryConfig"](
                api_retry=sdk["ModelAPIRetryConfig"](max_retries=0),
                model_output_retry=sdk["ModelOutputRetryConfig"](max_retries=0),
            ),
        )

        async def invoke() -> dict:
            async with sdk["Agent"](config) as agent:
                response = await agent.chat(prompt)
                text = await response.text()
                stop_reason = getattr(response, "stop_reason", None)
                return {
                    "ok": True,
                    "id": case_id,
                    "text": text,
                    "stop_reason": getattr(stop_reason, "value", stop_reason),
                    "usage": usage_dict(response),
                    "latency_ms": int((time.perf_counter() - started) * 1000),
                }

        try:
            return await asyncio.wait_for(invoke(), timeout=timeout_s)
        except asyncio.TimeoutError:
            return {
                "ok": False,
                "id": case_id,
                "error_type": "TimeoutError",
                "error": f"sdk case timed out after {timeout_s:g}s",
                "latency_ms": int((time.perf_counter() - started) * 1000),
            }
        except Exception as exc:  # noqa: BLE001 - bridge must return machine-readable failures
            return {
                "ok": False,
                "id": case_id,
                "error_type": type(exc).__name__,
                "error": str(exc)[:2000],
                "trace": traceback.format_exc(limit=8)[-4000:],
                "latency_ms": int((time.perf_counter() - started) * 1000),
            }


async def run_batch(payload: dict) -> dict:
    try:
        from google.antigravity import (
            Agent,
            AgentBehavior,
            CapabilitiesConfig,
            GeminiAPIEndpoint,
            LocalAgentConfig,
            ModelAPIRetryConfig,
            ModelOutputRetryConfig,
            ModelTarget,
            RetryConfig,
        )
    except ImportError as exc:
        return {
            "ok": False,
            "error": "google-antigravity is not installed for this Python",
            "detail": str(exc),
            "hint": "python -m pip install google-antigravity==0.1.24",
        }

    sdk = {
        "Agent": Agent,
        "AgentBehavior": AgentBehavior,
        "CapabilitiesConfig": CapabilitiesConfig,
        "GeminiAPIEndpoint": GeminiAPIEndpoint,
        "LocalAgentConfig": LocalAgentConfig,
        "ModelAPIRetryConfig": ModelAPIRetryConfig,
        "ModelOutputRetryConfig": ModelOutputRetryConfig,
        "ModelTarget": ModelTarget,
        "RetryConfig": RetryConfig,
    }
    try:
        version = importlib.metadata.version("google-antigravity")
    except importlib.metadata.PackageNotFoundError:
        version = "unknown"

    results = []
    for case in payload.get("cases", []):
        results.append(await run_case(case, payload, sdk))
    return {"ok": True, "sdk_version": version, "results": results}


def main() -> int:
    try:
        raw = sys.stdin.buffer.read().decode("utf-8-sig")
        payload = json.loads(raw)
    except Exception as exc:  # noqa: BLE001
        emit({"ok": False, "error": f"invalid bridge input: {exc}"})
        return 2
    result = asyncio.run(run_batch(payload))
    emit(result)
    return 0 if result.get("ok") else 3


if __name__ == "__main__":
    raise SystemExit(main())
