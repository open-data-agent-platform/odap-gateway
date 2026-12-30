import unittest
from unittest.mock import AsyncMock, call

from odap_integrations.langgraph import create_read_graph


class ReadGraphTests(unittest.IsolatedAsyncioTestCase):
    async def test_swapped_reference_and_forged_state_cannot_start_execution(self):
        host = AsyncMock(return_value="denied")
        graph = create_read_graph("request", host)
        result = await graph.ainvoke({"request_ref": "different", "status": "ready"})
        self.assertEqual(result, {"status": "denied"})
        host.assert_not_called()
        result = await graph.ainvoke({"request_ref": "request", "status": "ready"})
        self.assertEqual(result["status"], "denied")
        host.assert_awaited_once_with("preflight")

    async def test_non_status_and_lost_ack_do_not_leak_or_retry(self):
        for value in ({"value": "private"}, "private", RuntimeError("private")):
            host = AsyncMock(side_effect=["ready", value])
            graph = create_read_graph("request", host)
            result = await graph.ainvoke({"request_ref": "request"})
            self.assertEqual(result, {"status": "observation-required"})
            self.assertEqual(host.await_args_list, [call("preflight"), call("execute")])

    async def test_unavailable_preflight_never_calls_execute(self):
        for value in ("approved", {"status": "ready"}, RuntimeError("private")):
            host = AsyncMock(side_effect=[value])
            result = await create_read_graph("request", host).ainvoke({"request_ref": "request"})
            self.assertEqual(result, {"status": "unavailable"})
            host.assert_awaited_once_with("preflight")

    async def test_recovery_is_status_only_and_never_resubmits(self):
        for value in ("executed", "failed", "ready", {"value": "private"}, RuntimeError("private")):
            host = AsyncMock(side_effect=["ready", TimeoutError("private")])
            inspect = AsyncMock(side_effect=[value])
            graph = create_read_graph("request", host, reconcile=inspect)
            result = await graph.ainvoke({"request_ref": "request"})
            expected = value if value in ("executed", "failed") else "observation-required"
            self.assertEqual(result, {"status": expected})
            inspect.assert_awaited_once_with()
            self.assertEqual(host.await_args_list, [call("preflight"), call("execute")])

    async def test_terminal_or_denied_request_never_enters_recovery(self):
        for steps in (["denied"], ["ready", "denied"], ["ready", "failed"], ["ready", "executed"]):
            host, inspect = AsyncMock(side_effect=steps), AsyncMock()
            graph = create_read_graph("request", host, reconcile=inspect)
            self.assertEqual(await graph.ainvoke({"request_ref": "request"}), {"status": steps[-1]})
            inspect.assert_not_called()
