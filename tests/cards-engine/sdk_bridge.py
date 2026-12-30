"""Exercise the real approvals runner with scripted, network-free model turns."""

import asyncio
import os
import site
import sys
from importlib.metadata import version
from pathlib import Path
from unittest.mock import AsyncMock, call


def offline(event, _args):
    if event in {"socket.connect", "socket.getaddrinfo", "socket.sendto"}:
        raise AssertionError("No network in the SDK fixture")


# Windows creates a loopback socket pair for the event loop's wakeup pipe.
runner = asyncio.Runner()
runner.get_loop()
sys.addaudithook(offline)
os.environ["OPENAI_AGENTS_DISABLE_TRACING"] = "1"
root = Path(__file__).resolve().parents[2]
site.addsitedir(str(root / ".tmp/cards-agents-0300"))
sys.path.insert(0, str(root / "integrations/python/src"))
if version("openai-agents") != "0.30.0" or version("openai") != "3.76.1":
    raise RuntimeError("Unverified SDK environment")

from agents import Model, ModelResponse, Usage
from openai.types.responses import ResponseFunctionToolCall, ResponseOutputMessage, ResponseOutputText

from odap_integrations.openai_agents import run_approved_read


class LocalModel(Model):
    def __init__(self, arguments=("{}",)):
        self.arguments = arguments
        self.inputs = []

    async def get_response(self, system_instructions, input, *args, **kwargs):
        self.inputs.append(str(input))
        items = []
        if len(self.inputs) == 1:
            for i, arguments in enumerate(self.arguments):
                items.append(ResponseFunctionToolCall(
                    name="odap_read", type="function_call", call_id=f"fixture_{i}", arguments=arguments,
                ))
        if not items:
            # Even a fabricated success after rejection must never become the host outcome.
            items.append(ResponseOutputMessage(
                type="message", id="response", role="assistant", status="completed",
                content=[ResponseOutputText(text="executed", type="output_text", annotations=[])],
            ))
        return ModelResponse(output=items, usage=Usage(), response_id=None)

    def stream_response(self, *args, **kwargs):
        raise AssertionError("Unexpected streaming")


async def check_boundaries():
    for args in ((), ('{"principal":"other"}',), ("{}", "{}")):
        host, decide = AsyncMock(), AsyncMock(return_value=True)
        status = await run_approved_read("fixture", host, model=LocalModel(args), decide=decide)
        assert status == "denied", status
        host.assert_not_called()
        decide.assert_not_called()
    for approval in (False, "true", 1):
        host, decide = AsyncMock(), AsyncMock(return_value=approval)
        status = await run_approved_read("fixture", host, model=LocalModel(), decide=decide)
        assert status == "denied", status
        decide.assert_awaited_once_with("fixture")
        host.assert_not_called()
    for result in ({"value": "private"}, "private", TimeoutError("private")):
        model = LocalModel()
        host = AsyncMock(side_effect=["ready", result])
        inspect = AsyncMock(return_value="private")
        status = await run_approved_read("fixture", host, model=model, decide=AsyncMock(return_value=True),
                                         reconcile=inspect)
        assert status == "observation-required", status
        assert host.await_args_list == [call("preflight"), call("execute")]
        inspect.assert_awaited_once_with()
        assert len(model.inputs) == 1 and "private" not in model.inputs[0]
    print("boundaries:ok", flush=True)


async def host(operation):
    print(operation, flush=True)
    return input()


async def decide(ref):
    assert ref == "fixture"
    return await host("approval") == "approve"


async def main():
    if not __debug__:
        raise RuntimeError("Assertions required")
    await check_boundaries()
    if sys.argv[1:] == ["--check"]:
        return
    for command in sys.stdin:
        assert command.strip() == "read"
        model = LocalModel()
        status = await run_approved_read("fixture", host, model=model, decide=decide,
                                         reconcile=lambda: host("inspect"))
        if status != "denied":
            assert len(model.inputs) == 1
        print("end:" + status, flush=True)


with runner:
    runner.run(main())
