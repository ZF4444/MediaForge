"""OpenAI Images 编辑请求：参考图无法读取时必须明确报错，不能发出非 multipart 请求。

背景：姿势编辑页曾把参考图作为 data: URL 提交。后端只能把已存储的 /api/files/ 地址转成本地文件，
data: 地址被跳过后 files 为空，httpx 会改用 application/x-www-form-urlencoded 发送，上游返回
"multipart boundary not found"，用户看不出原因。
"""

from __future__ import annotations

import asyncio
from dataclasses import replace

import httpx
import pytest
from fastapi import HTTPException

from app.ai.adapters.openai_images import OpenAIImagesExecutor
from tests.test_ai_gateway import _request


def _executor(tmp_path, *, resolvable: dict[str, str], seen: list):
    async def api_key(_connection_id):
        return "test"

    async def resolve_file(url):
        return resolvable.get(url)

    def respond(request):
        seen.append(request)
        return httpx.Response(200, json={"data": [{"url": "https://example.test/out.png"}]})

    return OpenAIImagesExecutor(
        endpoint=lambda connection, _setting, path: connection["base_url"] + path,
        headers=lambda **_kwargs: {},
        api_key=api_key,
        resolve_file=resolve_file,
        to_data_url=None,
        content_type=lambda _path: "image/png",
        is_cloudwise=lambda _connection: False,
        unsupported=lambda _response: False,
        wait_task=None,
        client_factory=lambda **kwargs: httpx.AsyncClient(transport=httpx.MockTransport(respond), **kwargs),
        timeout=5,
        long_timeout=10,
    )


@pytest.mark.parametrize(
    "url",
    [
        "data:image/png;base64,AAAA",
        "https://example.com/external.png",
        "/not-a-stored-file.png",
    ],
)
def test_gpt_image_2_edit_rejects_references_that_cannot_be_read(tmp_path, url):
    seen: list = []
    executor = _executor(tmp_path, resolvable={}, seen=seen)
    request = replace(_request(), model="gpt-image-2", reference_images=[{"url": url}])

    with pytest.raises(HTTPException) as caught:
        asyncio.run(executor.generate(request))

    assert caught.value.status_code == 400
    assert "/api/files/" in caught.value.detail
    # 没有向上游发出任何请求（尤其不能是非 multipart 的编辑请求）。
    assert seen == []


def test_gpt_image_2_edit_with_a_readable_reference_is_multipart(tmp_path):
    image = tmp_path / "reference.png"
    image.write_bytes(b"reference image")
    seen: list = []
    executor = _executor(tmp_path, resolvable={"/api/files/ok.png": str(image)}, seen=seen)
    request = replace(_request(), model="gpt-image-2", reference_images=[{"url": "/api/files/ok.png"}])

    asyncio.run(executor.generate(request))

    assert len(seen) == 1
    assert seen[0].url.path.endswith("/images/edits")
    assert seen[0].headers["content-type"].startswith("multipart/form-data; boundary=")


def test_gpt_image_2_edit_uses_the_readable_reference_when_others_are_skipped(tmp_path):
    """一部分参考图可读时照常发出 multipart 请求，不整体报错。"""
    image = tmp_path / "reference.png"
    image.write_bytes(b"reference image")
    seen: list = []
    executor = _executor(tmp_path, resolvable={"/api/files/ok.png": str(image)}, seen=seen)
    request = replace(
        _request(),
        model="gpt-image-2",
        reference_images=[{"url": "data:image/png;base64,AAAA"}, {"url": "/api/files/ok.png"}],
    )

    asyncio.run(executor.generate(request))

    assert len(seen) == 1
    assert seen[0].headers["content-type"].startswith("multipart/form-data; boundary=")


def test_mask_alone_does_not_satisfy_the_reference_requirement(tmp_path):
    """只有蒙版可读、主图都读不到时同样报错（蒙版不是参考图）。"""
    mask = tmp_path / "mask.png"
    mask.write_bytes(b"mask")
    seen: list = []
    executor = _executor(tmp_path, resolvable={"/api/files/mask.png": str(mask)}, seen=seen)
    request = replace(
        _request(),
        model="gpt-image-2",
        reference_images=[
            {"url": "data:image/png;base64,AAAA"},
            {"url": "/api/files/mask.png", "role": "mask"},
        ],
    )

    with pytest.raises(HTTPException) as caught:
        asyncio.run(executor.generate(request))

    assert caught.value.status_code == 400
    assert seen == []
