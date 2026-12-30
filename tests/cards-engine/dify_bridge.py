"""One synthetic Graphon run. The parent drives the in-process MCP client."""

import json
import sys
import time
from importlib.metadata import version
from pathlib import Path

root = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(root / path) for path in (
    "integrations/dify", ".tmp/cards-graphon", ".tmp/integration-python/Lib/site-packages",
)]
if version("graphon") != "0.10.0" or version("PyYAML") != "6.0.3":
    raise RuntimeError("Unverified workflow runtime")

import yaml
from graphon.engine.engine import Engine
from graphon.engine_events.graph import GraphRunSucceededEvent
from graphon.graph import Graph
from graphon.model_runtime.entities.llm_entities import LLMUsage
from graphon.nodes.code import CodeNode
from graphon.nodes.code.limits import CodeNodeLimits
from graphon.nodes.end.end_node import EndNode
from graphon.nodes.start import StartNode
from graphon.nodes.tool import ToolNode
from graphon.nodes.tool_runtime_entities import ToolRuntimeHandle, ToolRuntimeMessage, ToolRuntimeParameter
from graphon.runtime.init_params import InitParams
from graphon.runtime.runtime_state import RuntimeState
from graphon.runtime.variable_pool import VariablePool

from workflow import build


class Tool:
    def get_runtime(self, *, node_data, **kwargs):
        if node_data.provider_type != "mcp" or node_data.provider_id != "fixture":
            raise ValueError("Unexpected provider")
        return ToolRuntimeHandle(node_data.tool_name)

    def get_runtime_parameters(self, **kwargs):
        return [ToolRuntimeParameter("requestId", required=True)]

    def invoke(self, *, tool_runtime, tool_parameters, **kwargs):
        print(json.dumps({"tool": tool_runtime.raw, "args": tool_parameters}), flush=True)
        # Model Dify's conversion of a single MCP text object to a JSON message.
        yield ToolRuntimeMessage(type="json", message=ToolRuntimeMessage.JsonMessage(json_object=json.loads(input())))

    def get_usage(self, **kwargs):
        return LLMUsage.empty_usage()


class FixtureExecutor:
    def __init__(self, source):
        self.source = source

    def execute(self, *, language, code, inputs):
        if language != "python3" or code != self.source:
            raise ValueError("Unexpected code node")
        # Only code produced by the local builder with hard-coded settings, never an imported DSL.
        scope = {}
        exec(self.source, scope)
        return scope["main"](**inputs)

    def is_execution_error(self, error):
        return False


class Factory:
    classes = {"start": StartNode, "tool": ToolNode, "code": CodeNode, "end": EndNode}

    def __init__(self, state, source):
        self.state = state
        self.executor = FixtureExecutor(source)

    def with_graph_config(self, graph_config):
        self.params = InitParams(workflow_id="fixture", graph_config=graph_config, run_context={}, call_depth=0)
        return self

    def validate_node(self, config):
        node = self.classes[config["data"]["type"]]
        node.validate_node_data(config["data"])
        return node.execution_type

    def create_node(self, config):
        node = self.classes[config["data"]["type"]]
        options = {}
        if node is ToolNode:
            options = {"runtime": Tool(), "tool_file_manager": None}
        elif node is CodeNode:
            options = {"code_executor": self.executor, "code_limits": CodeNodeLimits(2048, 100, -100, 2, 3, 8, 8, 8)}
        return node(config["id"], node.validate_node_data(config["data"]), init_params=self.params,
                    runtime_state=self.state, **options)


operation, reference = sys.argv[1:]
app = build(operation, "fixture", "https://review.example.test/new" if operation == "reason" else None)
config = yaml.safe_load(json.dumps(app))["workflow"]["graph"]
state = RuntimeState(variable_pool=VariablePool(), start_at=time.time(), workflow_id="fixture")
state.variable_pool.add(["1", "requestId"], reference)
factory = Factory(state, app["workflow"]["graph"]["nodes"][2]["data"]["code"])
graph = Graph.init(graph_config=config, node_factory=factory, root_node_id="1")
events = list(Engine(graph, state, workers=1).run())
if not isinstance(events[-1], GraphRunSucceededEvent):
    raise RuntimeError("Workflow failed")
print(json.dumps({"outputs": events[-1].outputs}))
