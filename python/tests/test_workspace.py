import asyncio

from sofia_runtime.security import ExecutionPolicy
from sofia_runtime.tools import RegistryToolGateway, ToolContext, ToolRegistry
from sofia_runtime.workspace import WorkspaceRuntime, create_workspace_tools


def test_workspace_tools_read_write_and_list(tmp_path) -> None:
    runtime = WorkspaceRuntime(tmp_path, ExecutionPolicy())
    async def scenario():
        assert (await runtime.write_file("src/main.py", "print('hi')"))["path"] == "src/main.py"
        assert (await runtime.read_file("src/main.py"))["content"] == "print('hi')"
        assert any(item["path"] == "src" for item in await runtime.list_files("."))
    asyncio.run(scenario())


def test_workspace_rejects_traversal_and_secrets(tmp_path) -> None:
    runtime = WorkspaceRuntime(tmp_path, ExecutionPolicy())
    for path in ("../outside.txt", ".env", ".env.production", ".git/config", ".sofia/secrets/token", "certs/server.pem", "id_rsa", "credentials.json"):
        try:
            runtime.resolve(path, allow_missing=True)
        except PermissionError:
            pass
        else:
            raise AssertionError(f"unsafe path accepted: {path}")


def test_tool_gateway_runs_workspace_read(tmp_path) -> None:
    runtime = WorkspaceRuntime(tmp_path, ExecutionPolicy())
    (tmp_path / "README.md").write_text("Sofia", encoding="utf-8")
    gateway = RegistryToolGateway(registry=ToolRegistry(create_workspace_tools(runtime)),
                                  policy=ExecutionPolicy(), runtime=runtime)
    result = asyncio.run(gateway.execute("workspace.read_file", {"path":"README.md"},
                                         ToolContext(runtime=runtime)))
    assert result.ok
    assert result.data["content"] == "Sofia"


def test_process_execution_is_disabled_by_default(tmp_path) -> None:
    runtime = WorkspaceRuntime(tmp_path, ExecutionPolicy())
    gateway = RegistryToolGateway(registry=ToolRegistry(create_workspace_tools(runtime)),
                                  policy=ExecutionPolicy(), runtime=runtime)
    result = asyncio.run(gateway.execute("terminal.run", {"argv":["python","-V"]},
                                         ToolContext(runtime=runtime)))
    assert not result.ok
    assert result.error and result.error["category"] == "permission_error"
