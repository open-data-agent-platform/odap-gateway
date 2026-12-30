"""Single-use offline bridge. The parent binds the approved request, not this process."""

import asyncio
import sys
from importlib.metadata import version
from pathlib import Path

root = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(root / "integrations/python/src"), str(root / ".tmp/integration-python/Lib/site-packages")]
if version("langgraph") != "1.2.22" or version("langchain-core") != "1.8.0":
    raise RuntimeError("Unverified graph runtime")

from odap_integrations.langgraph import create_read_graph


async def host(operation):
    print(operation, flush=True)
    return input()


async def main():
    inspect = (lambda: host("inspect")) if sys.argv[1:] == ["--reconcile"] else None
    graph = create_read_graph("fixture", host, reconcile=inspect)
    state = await graph.ainvoke({"request_ref": "fixture"})
    if set(state) != {"status"}:
        raise RuntimeError("Unexpected graph state")
    print("end:" + state["status"], flush=True)


asyncio.run(main())
