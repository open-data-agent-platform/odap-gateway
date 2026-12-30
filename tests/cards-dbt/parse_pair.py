"""Generate two real, parse-only dbt manifests from an isolated synthetic project."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

PROJECT = Path(__file__).resolve().parent / "project"
ROOT = PROJECT.parents[2]
OLD = "successful_txn_count >= 1 as is_active"
NEW = "successful_txn_count >= 3 as is_active"


def parse(directory, revision, quiet=False):
    project = shutil.copytree(PROJECT, directory / revision)
    model = project / "models/card_month.sql"
    source = model.read_bytes()
    if source.count(OLD.encode()) != 1:
        raise ValueError("Unexpected source rule")
    if revision == "v2":
        model.write_bytes(source.replace(OLD.encode(), NEW.encode()))

    env = {k: os.environ[k] for k in ("SystemRoot", "COMSPEC", "PATH", "TEMP", "TMP") if k in os.environ}
    env.update(DBT_SEND_ANONYMOUS_USAGE_STATS="false", DO_NOT_TRACK="1",
               HOME=str(project), USERPROFILE=str(project), PYTHONUTF8="1")
    subprocess.run([sys.executable, "-I", "-B", str(Path(__file__).resolve()), "--parse"],
                   cwd=project, env=env, check=True, stdout=subprocess.DEVNULL if quiet else None,
                   stderr=subprocess.DEVNULL if quiet else None)
    artifact = project / "target/manifest.json"
    data = artifact.read_bytes()
    manifest = json.loads(data)
    meta = manifest["metadata"]
    if (meta["project_name"], meta["adapter_type"], meta["dbt_version"], meta["dbt_schema_version"]) != (
            "odap_cards", "postgres", "1.12.7", "https://schemas.getdbt.com/dbt/manifest/v12.json"):
        raise ValueError("Unexpected manifest metadata")
    return manifest, hashlib.sha256(data).hexdigest()


def check_pair(first, second):
    for metric, model, table in (("monthly_active_cards", "card_month", "card_totals"),
                                 ("monthly_issued_cards", "issuance_events", "card_issues")):
        path = [f"metric.odap_cards.{metric}", f"semantic_model.odap_cards.{model}",
                f"model.odap_cards.{model}", f"source.odap_cards.synthetic.{table}"]
        for manifest in (first, second):
            for idx, kind in enumerate(("metrics", "semantic_models", "nodes", "sources")):
                child = path[idx]
                resource = manifest[kind].get(child)
                if (not resource or resource["unique_id"] != child or resource["config"]["enabled"] is not True
                        or resource["resource_type"] != child.split(".")[0] or resource["package_name"] != "odap_cards"):
                    raise ValueError("Invalid or missing resource")
                parents = path[idx + 1:idx + 2]
                if (manifest["parent_map"].get(child) != parents or
                        resource.get("depends_on", {}).get("nodes", []) != parents or
                        manifest["child_map"].get(child) != path[max(0, idx - 1):idx]):
                    raise ValueError("Missing or unexpected dependency")
        for field in ("database", "schema", "identifier", "source_name"):
            if first["sources"][path[-1]][field] != second["sources"][path[-1]][field]:
                raise ValueError("Unexpected source change")
        for field in ("type", "type_params", "filter", "depends_on"):
            if first["metrics"][path[0]][field] != second["metrics"][path[0]][field]:
                raise ValueError("Unexpected downstream metric change")
    key = "model.odap_cards.card_month"
    if set(first["nodes"]) != set(second["nodes"]) or {
            k for k, v in first["nodes"].items() if v["raw_code"] != second["nodes"][k]["raw_code"]} != {key}:
        raise ValueError("Unexpected model changes")
    original = first["nodes"][key]["raw_code"]
    if original.count(OLD) != 1 or original.replace(OLD, NEW) != second["nodes"][key]["raw_code"]:
        raise ValueError("Unexpected activity change")


def generate_pair(quiet=False):
    tmp = ROOT / ".tmp"
    tmp.mkdir(exist_ok=True)
    directory = Path(tempfile.mkdtemp(prefix="cards-dbt-", dir=tmp))
    first, digest1 = parse(directory, "v1", quiet)
    second, digest2 = parse(directory, "v2", quiet)
    check_pair(first, second)
    return {"project": "odap_cards", "directory": directory.name, "v1": digest1, "v2": digest2}


if __name__ == "__main__":
    if sys.argv[1:] == ["--parse"]:
        from importlib.metadata import version
        import site
        for packages in ("parallel-dbt", "catalog-python/Lib/site-packages"):
            site.addsitedir(str(ROOT / ".tmp" / packages))
        if version("dbt-postgres") != "1.11.0" or version("dbt-core") != "1.12.7":
            raise ValueError("Unexpected dbt installation")
        from dbt.cli.main import dbtRunner
        result = dbtRunner().invoke(["parse", "--profiles-dir", ".", "--project-dir", ".", "--no-partial-parse"])
        if not result.success:
            raise SystemExit(1)
    else:
        print(json.dumps(generate_pair()))
