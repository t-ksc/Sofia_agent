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



def test_composed_gateway_uses_only_injected_isolated_runner(tmp_path):
    class FakeRunner:
        async def run(self, *, argv, cwd, timeout_seconds, network_allowed):
            assert cwd == str(tmp_path.resolve())
            assert network_allowed is False
            return {"return_code": 0, "stdout": "isolated", "stderr": "", "sandbox": "test"}

    class Approval:
        async def request(self, **kwargs):
            assert kwargs["tool"] == "terminal.run"
            return True

    policy = ExecutionPolicy(allow_shell=True, allow_network=False)
    runtime, gateway = compose_project_gateway(
        tmp_path, policy=policy, approval=Approval(), process_runner=FakeRunner(),
    )
    result = asyncio.run(gateway.execute(
        "terminal.run", {"argv": ["python", "-V"]},
        ToolContext(runtime=runtime, principal_id="owner"),
    ))
    assert result.ok
    assert result.data["stdout"] == "isolated"


def test_composed_gateway_never_runs_process_without_runner_even_with_shell_policy(tmp_path):
    policy = ExecutionPolicy(allow_shell=True, allow_network=False)
    runtime, gateway = compose_project_gateway(tmp_path, policy=policy)
    result = asyncio.run(gateway.execute(
        "terminal.run", {"argv": ["python", "-V"]},
        ToolContext(runtime=runtime, principal_id="owner"),
    ))
    assert not result.ok
    assert result.error and result.error["category"] == "permission_error"


def test_composed_gateway_registers_only_explicitly_injected_browser_runtime(tmp_path):
    class BrowserRuntime:
        egress_protected = False
        async def launch(self):
            raise AssertionError("must fail closed before browser launch")

    _, gateway = compose_project_gateway(
        tmp_path, policy=ExecutionPolicy(), browser_runtime=BrowserRuntime(),
    )
    names = {tool["name"] for tool in gateway.list_tools()}
    assert {"browser.open", "browser.goto", "browser.navigate", "browser.click",
            "browser.screenshot", "browser.close_session"} <= names

    result = asyncio.run(gateway.execute(
        "browser.open", {}, ToolContext(
            runtime=None, principal_id="owner", run_id="run-1",
        ),
    ))
    assert not result.ok
    assert result.error and result.error["category"] == "permission_error"
