"""Single-call OpenAI Agents SDK approval with a separate ODAP decision."""

import re
from collections.abc import Awaitable, Callable

from agents import Agent, Model, RunConfig, Runner, function_tool

from ._read_status import Inspector, ReadHost, host_status, inspect_status


async def run_approved_read(
    request_ref: str,
    host: ReadHost,
    *,
    model: Model,
    decide: Callable[[str], Awaitable[bool]],
    reconcile: Inspector | None = None,
) -> str:
    """Run one host-bound read. Only the host knows the principal, grant and result.

    Bind all callbacks to the same authenticated request. The decision callback
    must resolve its opaque reference in trusted state, not ask the model. The
    optional reconciliation callback is status-only and must not resubmit.
    """
    if not isinstance(request_ref, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", request_ref):
        raise ValueError("Invalid request reference")
    if not isinstance(model, Model):
        raise TypeError("An explicit SDK model is required")

    approved = started = False
    outcome = "denied"

    @function_tool(needs_approval=True, failure_error_function=None)
    async def odap_read() -> str:
        """Request the bound read and return its status, never its value."""
        nonlocal started, outcome
        if not approved or started:
            return "denied"
        started = True
        ready = await host_status(host, "preflight")
        if ready != "ready":
            outcome = ready
            return outcome
        outcome = "observation-required"
        outcome = await host_status(host, "execute")
        return outcome

    agent = Agent(name="ODAP", model=model, tools=[odap_read], tool_use_behavior="stop_on_first_tool")
    config = RunConfig(tracing_disabled=True)
    try:
        paused = await Runner.run(agent, "Request the bound read.", run_config=config, max_turns=2)
        if len(paused.interruptions) != 1:
            return "denied"
        item = paused.interruptions[0]
        if item.tool_name != odap_read.name or not isinstance(item.arguments, str):
            return "denied"
        if not re.fullmatch(r"[ \t\r\n]*\{[ \t\r\n]*\}[ \t\r\n]*", item.arguments):
            return "denied"
        state = paused.to_state()
        approved = await decide(request_ref) is True
        if approved:
            state.approve(item)
        else:
            state.reject(item)
        await Runner.run(agent, state, run_config=config, max_turns=2)
    except Exception:  # noqa: BLE001 - do not disclose SDK or decision callback errors
        if not started:
            return "unavailable"

    # Neither model output nor an SDK approval is a provider acknowledgement.
    if outcome == "observation-required" and reconcile is not None:
        return await inspect_status(reconcile)
    return outcome
