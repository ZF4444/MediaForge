"""姿势编辑「生成 FBX」自动关联已启用的 ComfyUI 连接。

工作流自身的 enabled 开关只管画布，姿势编辑页直接调用它，不应被拦截；
但请求必须携带 connection_id，否则 generate() 会以 400 拒绝。
"""

from __future__ import annotations

import asyncio
from io import BytesIO

import pytest
from fastapi import HTTPException
from PIL import Image

import main as main_module
from app.ai.domain import Connection
from app.models import GenerateRequest
from app.services import comfyui_connections


def _png_bytes() -> bytes:
    buffer = BytesIO()
    Image.new("RGB", (4, 4), "white").save(buffer, format="PNG")
    return buffer.getvalue()


class _Upload:
    filename = "pose.png"
    content_type = "image/png"

    def __init__(self, content: bytes):
        self._content = content

    async def read(self) -> bytes:
        return self._content


def _connection(connection_id: str, *, protocol: str = "comfyui", enabled: bool = True, primary: bool = False):
    return Connection(
        id=connection_id,
        protocol=protocol,
        name=connection_id,
        base_url="http://192.168.50.35:8188",
        enabled=enabled,
        primary=primary,
    )


@pytest.fixture
def repository(monkeypatch):
    """让 default_comfyui_connection_id 读取内存里的连接列表。"""
    connections: list[Connection] = []

    class FakeRepository:
        def connections(self, *, include_disabled: bool = False):
            return [item for item in connections if include_disabled or item.enabled]

    monkeypatch.setattr(comfyui_connections, "DatabaseAIRepository", FakeRepository)
    return connections


# --- 选取连接 -----------------------------------------------------------------------------


def test_default_connection_prefers_primary(repository):
    repository.extend([_connection("a"), _connection("b", primary=True), _connection("c")])
    assert comfyui_connections.default_comfyui_connection_id() == "b"


def test_default_connection_falls_back_to_first_enabled(repository):
    repository.extend([_connection("a"), _connection("b")])
    assert comfyui_connections.default_comfyui_connection_id() == "a"


def test_default_connection_ignores_disabled_and_other_protocols(repository):
    repository.extend(
        [
            _connection("off", enabled=False, primary=True),
            _connection("rh", protocol="runninghub", primary=True),
            _connection("ok"),
        ]
    )
    assert comfyui_connections.default_comfyui_connection_id() == "ok"


def test_default_connection_is_empty_without_enabled_comfyui(repository):
    repository.extend([_connection("off", enabled=False), _connection("rh", protocol="runninghub")])
    assert comfyui_connections.default_comfyui_connection_id() == ""


# --- 路由 ---------------------------------------------------------------------------------


def test_route_returns_400_without_connection_and_uploads_nothing(monkeypatch):
    monkeypatch.setattr(main_module, "default_comfyui_connection_id", lambda: "")
    monkeypatch.setattr(main_module, "comfyui_endpoints", lambda: pytest.fail("不应在没有连接时上传"))

    with pytest.raises(HTTPException) as caught:
        asyncio.run(main_module.pose_studio_generate_fbx(_Upload(_png_bytes())))

    assert caught.value.status_code == 400
    assert "ComfyUI 连接" in caught.value.detail


@pytest.mark.parametrize(
    ("matches", "status", "message"),
    [
        ([], 500, "导入 Sam3DBody.json（API 格式）"),
        ([{"name": "first.json"}, {"name": "second.json"}], 409, "找到多个 Sam3D-Body 工作流"),
    ],
)
def test_route_reports_workflow_lookup_error_before_upload(monkeypatch, matches, status, message):
    monkeypatch.setattr(main_module, "default_comfyui_connection_id", lambda: "legacy:comfyui")
    monkeypatch.setattr(main_module, "get_comfy_workflow", lambda _name: None)
    monkeypatch.setattr(main_module, "find_sam3d_workflows", lambda: matches)
    monkeypatch.setattr(main_module, "get_comfyui_client", lambda: pytest.fail("工作流未确定时不应上传"))

    with pytest.raises(HTTPException) as caught:
        asyncio.run(main_module.pose_studio_generate_fbx(_Upload(_png_bytes())))

    assert caught.value.status_code == status
    assert message in caught.value.detail


def test_route_passes_connection_id_and_renamed_workflow_to_generate(monkeypatch):
    captured: dict = {}

    class _Response:
        status_code = 200

        def json(self):
            return {"name": "pose_uploaded.png"}

    class _Transport:
        def __init__(self, **_kwargs):
            pass

        async def upload(self, *_args, **_kwargs):
            return _Response()

    def fake_generate(request: GenerateRequest):
        captured["request"] = request
        return {"error": "stop-here"}

    import app.ai.adapters.comfyui_assets as assets

    monkeypatch.setattr(assets, "ComfyUIAssetTransport", _Transport)
    monkeypatch.setattr(main_module, "get_comfyui_client", lambda: object())
    monkeypatch.setattr(main_module, "default_comfyui_connection_id", lambda: "legacy:comfyui")
    monkeypatch.setattr(main_module, "comfyui_endpoints", lambda: ["http://192.168.50.35:8188"])
    monkeypatch.setattr(main_module, "get_comfy_workflow", lambda _name: None)
    monkeypatch.setattr(
        main_module,
        "find_sam3d_workflows",
        lambda: [
            {
                "name": "custom/生产姿势工作流.json",
                "workflow": {
                    "1": {"class_type": "LoadImage", "inputs": {"image": "original.png"}},
                    "9": {"class_type": "SAM3DBodyExportFBX", "inputs": {}},
                },
            }
        ],
    )
    monkeypatch.setattr(main_module, "generate", fake_generate)

    with pytest.raises(HTTPException) as caught:
        asyncio.run(main_module.pose_studio_generate_fbx(_Upload(_png_bytes())))

    # fake_generate 返回 error，路由据此以 502 结束；这里只关心发给 generate 的请求。
    assert caught.value.status_code == 502
    request = captured["request"]
    assert request.connection_id == "legacy:comfyui"
    assert request.workflow_json == "custom/生产姿势工作流.json"
    assert request.params["1"] == {"image": "pose_uploaded.png"}
    assert request.params["9"]["output_filename"].endswith(".fbx")


def test_generate_accepts_connection_id_for_a_disabled_workflow(monkeypatch):
    """generate() 按 connection_id 解析连接，不看工作流的 enabled 开关。"""
    seen: dict = {}

    class FakeRepository:
        def connections(self, *, include_disabled: bool = False):
            return [_connection("legacy:comfyui")]

    monkeypatch.setattr("app.ai.database_repository.DatabaseAIRepository", FakeRepository)
    monkeypatch.setattr(main_module, "DatabaseAIRepository", FakeRepository)
    # 工作流存在但 enabled=false：generate() 读取它时不应因此失败。
    disabled = {"name": "custom/Sam3DBody.json", "workflow": {}, "config": {"enabled": False}}
    monkeypatch.setattr(
        main_module, "get_comfy_workflow", lambda name: seen.setdefault("workflow_name", name) and disabled
    )
    monkeypatch.setattr(main_module, "require_target_access", lambda *_args: None)
    monkeypatch.setattr(main_module, "collect_required_comfy_media", lambda _params: [])
    monkeypatch.setattr(main_module, "_sam3d_workflow_info", lambda: (None, None, None))
    monkeypatch.setattr("app.core.http_client._COMFYUI_DESTINATIONS", None)

    request = GenerateRequest(prompt="", connection_id="legacy:comfyui", workflow_json="custom/Sam3DBody.json")
    result = main_module.generate(request)

    # 连接与资源解析通过后才会读取工作流；停用的工作流没有在此被拦截。
    assert seen["workflow_name"] == "custom/Sam3DBody.json"
    error = str(result.get("error") or "")
    for rejected in ("连接或资源不存在", "必须提供", "不匹配"):
        assert rejected not in error
    # 没有安装 allowlist，出网被拒绝：说明请求已越过 connection_id 与连接解析，走到了真正出网这一步。
    assert "outbound destination rejected" in error


def test_generate_rejects_request_without_any_target():
    with pytest.raises(HTTPException) as caught:
        main_module.generate(GenerateRequest(prompt="", workflow_json="custom/Sam3DBody.json"))
    assert caught.value.status_code == 400
    assert "connection_id" in caught.value.detail


def test_route_downloads_and_registers_fbx_from_inside_the_event_loop(monkeypatch):
    """成功路径：generate 返回后，路由要在运行中的事件循环里下载并登记 FBX。

    fetch_comfy_output_bytes_by_name 内部用 asyncio.run，直接在事件循环里调用会抛
    "asyncio.run() cannot be called from a running event loop"，页面上表现为"未生成指定 FBX 文件"。
    这里用真实的 fetch_comfy_output_bytes_by_name，只替换它底层的网络客户端。
    """
    from contextlib import asynccontextmanager

    class _Response:
        status_code = 200

        def json(self):
            return {"name": "pose_uploaded.png"}

    class _UploadTransport:
        def __init__(self, **_kwargs):
            pass

        async def upload(self, *_args, **_kwargs):
            return _Response()

    class _FakeResponse:
        content = b"fbx-bytes"
        headers = {"content-type": "application/octet-stream"}

        def raise_for_status(self):
            return None

    class _FakeClient:
        async def get(self, *_args, **_kwargs):
            return _FakeResponse()

    @asynccontextmanager
    async def fake_client(**_kwargs):
        yield _FakeClient()

    import app.ai.adapters.comfyui_assets as assets

    seen: dict = {}

    def fake_generate(request: GenerateRequest):
        seen["fbx_name"] = request.params["4"]["output_filename"]
        return {"backend": "http://192.168.50.35:8188", "prompt_id": "p1", "workflow_json": request.workflow_json}

    def fake_register(content: bytes, name: str):
        seen["registered"] = (content, name)
        return {"success": True, "bones": 1}

    monkeypatch.setattr(assets, "ComfyUIAssetTransport", assets.ComfyUIAssetTransport)
    monkeypatch.setattr(main_module, "get_comfyui_client", lambda: object())
    monkeypatch.setattr(main_module, "new_comfyui_http_client", fake_client)
    monkeypatch.setattr(main_module, "default_comfyui_connection_id", lambda: "legacy:comfyui")
    monkeypatch.setattr(main_module, "comfyui_endpoints", lambda: ["http://192.168.50.35:8188"])
    monkeypatch.setattr(main_module, "_sam3d_workflow_info", lambda: ("custom/Sam3DBody.json", "1", "4"))
    monkeypatch.setattr(main_module, "generate", fake_generate)
    monkeypatch.setattr(main_module, "register_uploaded_fbx_model", fake_register)

    # 上传只替换传输层，保留下载使用的真实 ComfyUIAssetTransport。
    real_transport = assets.ComfyUIAssetTransport

    class _Transport(real_transport):
        async def upload(self, *_args, **_kwargs):
            return _Response()

    monkeypatch.setattr(assets, "ComfyUIAssetTransport", _Transport)

    result = asyncio.run(main_module.pose_studio_generate_fbx(_Upload(_png_bytes())))

    assert result["success"] is True
    assert seen["registered"] == (b"fbx-bytes", seen["fbx_name"])
    assert result["workflow_result"]["prompt_id"] == "p1"
    assert result["workflow_result"]["workflow_json"] == "custom/Sam3DBody.json"
