import asyncio

from sofia_runtime.runtime import compose_project_gateway
from sofia_runtime.security import ExecutionPolicy
from sofia_runtime.tools import ToolContext


def test_composed_project_gateway_reads_within_explicit_root(tmp_path):
    (tmp_path / "README.md").write_text("Sofia runtime", encoding="utf-8")
    runtime, gateway = compose_project_gateway(tmp_path, policy=ExecutionPolicy())
    result = asyncio.run(gateway.execute(
        "workspace.read_file", {"path": "README.md"},
        ToolContext(runtime=runtime, principal_id="owner"),
    ))
    assert result.ok
    assert result.data["content"] == "Sofia runtime"


def test_composed_project_gateway_fails_closed_for_writes_without_approval(tmp_path):
    runtime, gateway = compose_project_gateway(tmp_path, policy=ExecutionPolicy())
    result = asyncio.run(gateway.execute(
        "workspace.write_file", {"path": "new.txt", "content": "blocked"},
        ToolContext(runtime=runtime, principal_id="owner"),
    ))
    assert not result.ok
    assert result.error and result.error["category"] == "permission_error"
    assert not (tmp_path / "new.txt").exists()


def test_composed_project_gateway_keeps_process_execution_disabled(tmp_path):
    runtime, gateway = compose_project_gateway(tmp_path, policy=ExecutionPolicy())
    result = asyncio.run(gateway.execute(
        "terminal.run", {"argv": ["python", "-V"]},
        ToolContext(runtime=runtime, principal_id="owner"),
    ))
    assert not result.ok
    assert result.error and result.error["category"] == "permission_error"
