"""Model-free LangGraph adapters for evidence and host-controlled reads."""

import re
from typing import TypedDict

from langgraph.graph import END, START, MessagesState, StateGraph
from langgraph.prebuilt import ToolNode

from ._read_status import Inspector, ReadHost, host_status, inspect_status
from .evidence import EvidenceVerifier
from .langchain import create_tool


def create_graph(verifier: EvidenceVerifier):
    graph = StateGraph(MessagesState)
    graph.add_node(
        "odap_evidence", ToolNode([create_tool(verifier)], handle_tool_errors=True)
    )
    graph.add_edge(START, "odap_evidence")
    graph.add_edge("odap_evidence", END)
    return graph.compile()


class ReadInput(TypedDict):
    request_ref: str


class ReadOutput(TypedDict):
    status: str


class ReadState(ReadInput, ReadOutput):
    pass


def create_read_graph(request_ref: str, host: ReadHost, *, reconcile: Inspector | None = None):
    """Bind one opaque reference to a trusted host, never to model-supplied tool arguments.

    The host must authorize each operation independently and return only a status.
    No execution result, credential or approval token belongs in graph state.
    The optional callback inspects the original host-bound intent once. It must
    never dispatch a read or deliver a result.
    """
    if not isinstance(request_ref, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", request_ref):
        raise ValueError("Invalid request reference")

    async def preflight(state: ReadState):
        if state.get("request_ref") != request_ref:
            return {"status": "denied"}
        return {"status": await host_status(host, "preflight")}

    async def execute(state: ReadState):
        if state.get("request_ref") != request_ref or state.get("status") != "ready":
            return {"status": "denied"}
        return {"status": await host_status(host, "execute")}

    graph = StateGraph(ReadState, input_schema=ReadInput, output_schema=ReadOutput)
    graph.add_node("odap_preflight", preflight)
    graph.add_node("odap_execute", execute)
    graph.add_edge(START, "odap_preflight")
    graph.add_conditional_edges(
        "odap_preflight", lambda state: "odap_execute" if state["status"] == "ready" else END
    )
    if reconcile is None:
        graph.add_edge("odap_execute", END)
    else:
        async def observe(state: ReadState):
            if state.get("request_ref") != request_ref or state.get("status") != "observation-required":
                return {"status": "denied"}
            return {"status": await inspect_status(reconcile)}

        graph.add_node("odap_observe", observe)
        graph.add_conditional_edges(
            "odap_execute", lambda state: "odap_observe" if state["status"] == "observation-required" else END
        )
        graph.add_edge("odap_observe", END)
    return graph.compile()
