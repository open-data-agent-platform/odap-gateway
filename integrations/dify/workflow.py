"""Build a single-purpose Dify workflow without credentials or runtime URLs."""

import argparse
import inspect
import json
from pathlib import Path
import re


# These two pure functions are also the source of the Dify Python Code nodes.
def query(items, text):
    if text == "" and isinstance(items, list) and len(items) == 1:
        row = items[0]
        if isinstance(row, dict) and set(row) == {"status", "value"} and row["status"] == "authorized":
            count = row["value"]
            if (isinstance(count, str) and 1 <= len(count) <= 19 and count.isascii()
                    and count.isdecimal() and str(int(count)) == count and int(count) < 2**63):
                return {"decision": "authorized", "count": count, "next": "none"}
    return {"decision": "unavailable", "count": "", "next": "inspect-original-request"}


def reason(items, text, review_url):
    result = {"decision": "unavailable", "delivery": "unknown", "cost": "unknown",
              "next": "contact-owner", "review": ""}
    if text != "" or not isinstance(items, list) or len(items) != 1 or not isinstance(items[0], dict):
        return result
    row = items[0]
    if row == {"status": "reapproval-required", "next": "request-new-review"}:
        return dict(result, decision="reapproval-required", next="request-new-review", review=review_url)
    if set(row) == {"status"} and row["status"] in ("deployment-unverified", "not-submitted", "denied"):
        return dict(result, decision=row["status"])
    if set(row) != {"status", "delivery", "monetaryCost"} or row["monetaryCost"] != "unpriced":
        return result
    status, delivery = row["status"], row["delivery"]
    if status == "succeeded" and delivery in ("denied", "not-released", "unconfirmed"):
        return dict(result, decision=status, delivery=delivery, cost="unpriced", next="do-not-resend")
    if status in ("failed", "observation-required") and delivery == "not-released":
        return dict(result, decision=status, delivery=delivery, cost="unpriced", next="reconcile-with-owner")
    return result


def build(operation, provider, review_url=None):
    if not re.fullmatch(r"[a-z][a-z0-9_-]{0,62}", provider):
        raise ValueError("Expected an MCP server identifier")
    if operation == "reason":
        # A static, operator-reviewed HTTPS landing page only. Never attach the request reference.
        if not review_url or not re.fullmatch(
            r"https://(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?:/[a-zA-Z0-9_-]+)*/?", review_url
        ):
            raise ValueError("Expected a fixed HTTPS owner review page")
        project = reason
        fields = ["decision", "delivery", "cost", "next", "review"]
        args = "items, text, " + repr(review_url)
    elif operation == "query" and review_url is None:
        project = query
        fields = ["decision", "count", "next"]
        args = "items, text"
    else:
        raise ValueError("Expected query without a review URL or reason with one")

    tool = "odap_" + operation
    code = inspect.getsource(project) + f"\ndef main(items, text):\n    return {operation}({args})\n"
    steps = [
        {"type": "start", "title": "Original request", "variables": [
            {"variable": "requestId", "label": "Request ID", "type": "text-input",
             "required": True, "max_length": 128, "options": []},
        ]},
        {"type": "tool", "title": tool, "provider_type": "mcp", "provider_id": provider,
         "provider_name": provider, "tool_name": tool, "tool_label": tool, "tool_node_version": "2",
         "tool_configurations": {}, "tool_parameters": {"requestId": {"type": "variable", "value": ["1", "requestId"]}},
         "retry_config": {"retry_enabled": False, "max_retries": 0, "retry_interval": 0}},
        {"type": "code", "title": "Check response", "code_language": "python3", "code": code,
         "variables": [{"variable": "items", "value_selector": ["2", "json"]},
                       {"variable": "text", "value_selector": ["2", "text"]}],
         "outputs": {name: {"type": "string", "children": None} for name in fields}},
        {"type": "end", "title": "Outcome", "outputs": [
            {"variable": name, "value_type": "string", "value_selector": ["3", name]} for name in fields
        ]},
    ]
    nodes, edges = [], []
    for i, data in enumerate(steps, 1):
        pos = {"x": 40 + 310 * (i - 1), "y": 160}
        nodes.append({"id": str(i), "type": "custom", "data": data, "position": pos, "positionAbsolute": pos,
                      "sourcePosition": "right", "targetPosition": "left", "width": 244})
        if i > 1:
            edges.append({"id": f"{i-1}-{i}", "type": "custom", "source": str(i - 1), "target": str(i),
                          "sourceHandle": "source", "targetHandle": "target", "zIndex": 0,
                          "data": {"sourceType": steps[i-2]["type"], "targetType": data["type"],
                                   "isInIteration": False, "isInLoop": False}})
    return {
        "kind": "app", "version": "0.7.0", "dependencies": [],
        "app": {"name": "ODAP " + ("inspect request" if operation == "reason" else "single read"),
                "description": "Monthly card count. No automatic retries.", "mode": "workflow",
                "icon": "O", "icon_background": "#E0F2FE", "use_icon_as_answer_icon": False},
        "workflow": {"conversation_variables": [], "environment_variables": [], "rag_pipeline_variables": [],
                     "features": {"file_upload": {"enabled": False}, "retriever_resource": {"enabled": False}},
                     "graph": {"nodes": nodes, "edges": edges, "viewport": {"x": 0, "y": 0, "zoom": 1}}},
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("operation", choices=["query", "reason"])
    parser.add_argument("server_id")
    parser.add_argument("--review-url")
    options = parser.parse_args()
    try:
        app = build(options.operation, options.server_id, options.review_url)
    except ValueError as error:
        parser.error(str(error))
    # JSON is a YAML subset accepted by the DSL loader. Avoid shell redirection and BOMs.
    target = Path(f"odap-{options.operation}.yml")
    with target.open("x", encoding="utf-8", newline="\n") as output:
        json.dump(app, output, indent=2)
        output.write("\n")
