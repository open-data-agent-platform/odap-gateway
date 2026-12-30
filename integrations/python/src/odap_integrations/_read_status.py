"""Keep host values and exception details out of model inputs and agent state."""

from collections.abc import Awaitable, Callable
from typing import Literal

Operation = Literal["preflight", "execute"]
ReadHost = Callable[[Operation], Awaitable[str]]
Inspector = Callable[[], Awaitable[str]]


async def host_status(host: ReadHost, operation: Operation) -> str:
    fallback = "unavailable" if operation == "preflight" else "observation-required"
    allowed = ("ready", "denied") if operation == "preflight" else ("executed", "denied", "failed")
    try:
        status = await host(operation)
    except Exception:  # noqa: BLE001 - arbitrary host errors can contain protected data
        return fallback
    return status if type(status) is str and status in allowed else fallback


async def inspect_status(inspect: Inspector) -> str:
    try:
        status = await inspect()
    except Exception:  # noqa: BLE001 - loss of confirmation does not imply failure
        return "observation-required"
    return status if type(status) is str and status in ("executed", "failed") else "observation-required"
