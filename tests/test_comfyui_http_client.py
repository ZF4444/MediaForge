"""ComfyUI 出网客户端：只放行已启用 comfyui 连接的 host:port，且真实走连接层。

这些用例不 monkeypatch 客户端的 get/post，而是在 127.0.0.1 上起真实 HTTP 服务，
让请求经过 _ComfyUINetworkBackend 的 allowlist 与 IP 固定逻辑。
"""

from __future__ import annotations

import asyncio
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx
import pytest

from app.core import http_client
from app.core.outbound import OutboundAddressError, resolve_public_host_addresses


class _Handler(BaseHTTPRequestHandler):
    # HTTP/1.1 keep-alive：连接会留在客户端连接池里，才能复现连接池绑定事件循环的问题。
    protocol_version = "HTTP/1.1"

    def do_GET(self):  # noqa: N802
        body = b"comfy-ok"
        self.send_response(200)
        self.send_header("Content-Type", "text/plain")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):  # noqa: N802
        length = int(self.headers.get("Content-Length") or 0)
        self.rfile.read(length)
        body = b'{"name": "uploaded.png"}'
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_args):
        return None


@pytest.fixture
def local_servers():
    """两个监听 127.0.0.1 的真实服务：一个当作已配置的 ComfyUI，一个当作未配置的内部服务。"""
    servers = [ThreadingHTTPServer(("127.0.0.1", 0), _Handler) for _ in range(2)]
    threads = [threading.Thread(target=server.serve_forever, daemon=True) for server in servers]
    for thread in threads:
        thread.start()
    try:
        yield [server.server_address[1] for server in servers]
    finally:
        for server in servers:
            server.shutdown()
            server.server_close()


@pytest.fixture(autouse=True)
def _reset_comfyui_state():
    yield
    http_client._COMFYUI_CLIENT = None
    http_client.set_comfyui_destinations(None)


def _run(coro):
    return asyncio.run(coro)


def test_configured_private_destination_is_reachable(local_servers):
    allowed_port, _ = local_servers
    http_client.set_comfyui_destinations(lambda: {("127.0.0.1", allowed_port)})

    async def scenario():
        client = await http_client.open_comfyui_client()
        try:
            response = await client.get(f"http://127.0.0.1:{allowed_port}/view")
            upload = await client.post(
                f"http://127.0.0.1:{allowed_port}/upload/image",
                files={"image": ("demo.png", b"png-bytes", "image/png")},
            )
        finally:
            await http_client.close_comfyui_client()
        return response, upload

    response, upload = _run(scenario())
    assert response.status_code == 200
    assert response.content == b"comfy-ok"
    assert upload.json() == {"name": "uploaded.png"}


def test_unconfigured_private_destination_is_rejected(local_servers):
    allowed_port, other_port = local_servers
    http_client.set_comfyui_destinations(lambda: {("127.0.0.1", allowed_port)})

    async def scenario():
        client = await http_client.open_comfyui_client()
        try:
            # 同一主机、不同端口：不是已配置连接，必须被拒绝，且服务端不应收到请求。
            with pytest.raises(httpx.ConnectError, match="outbound destination rejected"):
                await client.get(f"http://127.0.0.1:{other_port}/view")
        finally:
            await http_client.close_comfyui_client()

    _run(scenario())


def test_all_destinations_are_rejected_when_no_provider_is_installed(local_servers):
    port, _ = local_servers
    http_client.set_comfyui_destinations(None)

    async def scenario():
        client = await http_client.open_comfyui_client()
        try:
            with pytest.raises(httpx.ConnectError, match="outbound destination rejected"):
                await client.get(f"http://127.0.0.1:{port}/view")
        finally:
            await http_client.close_comfyui_client()

    _run(scenario())


def test_allowlist_is_read_on_every_connection(local_servers):
    """连接被禁用或删除后，新建连接立即失效，不依赖进程内缓存。"""
    port, _ = local_servers
    allowed: set[tuple[str, int]] = {("127.0.0.1", port)}
    http_client.set_comfyui_destinations(lambda: set(allowed))

    async def scenario():
        client = await http_client.open_comfyui_client()
        try:
            assert (await client.get(f"http://127.0.0.1:{port}/view")).status_code == 200
            await client.aclose()  # 丢弃 keep-alive 连接，强制下一次重新建连
            allowed.clear()
            fresh = httpx.AsyncClient(
                transport=http_client._PinnedAsyncHTTPTransport(
                    limits=httpx.Limits(max_connections=1, max_keepalive_connections=0),
                    network_backend=http_client._ComfyUINetworkBackend(),
                )
            )
            try:
                with pytest.raises(httpx.ConnectError, match="outbound destination rejected"):
                    await fresh.get(f"http://127.0.0.1:{port}/view")
            finally:
                await fresh.aclose()
        finally:
            http_client._COMFYUI_CLIENT = None

    _run(scenario())


def test_connection_is_pinned_to_the_resolved_ip(monkeypatch):
    """allowlist 通过后，TCP 连接的目标是解析出的 IP，而不是再次交给解析器的主机名。"""
    connected: list[str] = []

    class Backend:
        async def connect_tcp(self, host, _port, **_kwargs):
            connected.append(host)
            return object()

        async def connect_unix_socket(self, *_args, **_kwargs):
            return object()

        async def sleep(self, _seconds):
            return None

    http_client.set_comfyui_destinations(lambda: {("comfy.internal", 8188)})
    monkeypatch.setattr(http_client, "_resolve_all_addresses", lambda *_args: ("192.168.50.35",))

    async def scenario():
        await http_client._ComfyUINetworkBackend(Backend()).connect_tcp("comfy.internal", 8188)

    _run(scenario())
    assert connected == ["192.168.50.35"]


def test_comfyui_client_does_not_follow_redirects_or_use_proxy(monkeypatch):
    monkeypatch.setenv("AI_OUTBOUND_PROXY", "http://proxy.invalid:3128")

    async def scenario():
        client = await http_client.open_comfyui_client()
        try:
            assert client.follow_redirects is False
            assert isinstance(client._transport, http_client._PinnedAsyncHTTPTransport)
            assert isinstance(client._transport._pool._network_backend, http_client._ComfyUINetworkBackend)
        finally:
            await http_client.close_comfyui_client()

    _run(scenario())


def test_get_comfyui_client_requires_startup():
    with pytest.raises(http_client.HttpClientUnavailableError):
        http_client.get_comfyui_client()


def test_throwaway_client_works_from_another_event_loop_in_a_worker_thread(local_servers):
    """generate() 在工作线程里用 asyncio.run 驱动自己的事件循环，进程级客户端的连接池绑定在主循环上。

    之前的测试都在同一个循环里跑，没覆盖这种情况；用进程级客户端会抛
    "is bound to a different event loop"。一次性客户端必须在另一个循环里可用，并保持 allowlist。
    """
    allowed_port, other_port = local_servers
    http_client.set_comfyui_destinations(lambda: {("127.0.0.1", allowed_port)})
    results: dict = {}

    async def main_loop():
        shared = await http_client.open_comfyui_client()
        try:
            assert (await shared.get(f"http://127.0.0.1:{allowed_port}/view")).status_code == 200

            def worker():
                async def inner():
                    async with http_client.new_comfyui_http_client(timeout=5) as client:
                        results["ok"] = (await client.get(f"http://127.0.0.1:{allowed_port}/view")).content
                        try:
                            await client.get(f"http://127.0.0.1:{other_port}/view")
                        except httpx.ConnectError as exc:
                            results["rejected"] = str(exc)

                asyncio.run(inner())

            thread = threading.Thread(target=worker)
            thread.start()
            await asyncio.to_thread(thread.join)
        finally:
            await http_client.close_comfyui_client()

    _run(main_loop())
    assert results["ok"] == b"comfy-ok"
    assert "outbound destination rejected" in results["rejected"]


# --- 公网校验保持不变 -------------------------------------------------------------------


def test_public_client_still_rejects_loopback(local_servers):
    """共享（公网）客户端不受 ComfyUI allowlist 影响：即使端口在 allowlist 里，也不能连回环。"""
    port, _ = local_servers
    http_client.set_comfyui_destinations(lambda: {("127.0.0.1", port)})

    async def scenario():
        client = await http_client.open_http_client()
        try:
            with pytest.raises(httpx.ConnectError, match="outbound destination rejected"):
                await client.get(f"http://127.0.0.1:{port}/view")
        finally:
            await http_client.close_http_client()

    try:
        _run(scenario())
    finally:
        http_client._CLIENT = None


def test_public_address_validation_rejects_private_hosts():
    with pytest.raises(OutboundAddressError):
        resolve_public_host_addresses("127.0.0.1", 8188)
    with pytest.raises(OutboundAddressError):
        resolve_public_host_addresses("192.168.50.35", 8188)


def test_comfyui_destinations_come_from_enabled_comfyui_connections(monkeypatch):
    from app.services import comfyui_connections

    monkeypatch.setattr(
        comfyui_connections,
        "comfyui_endpoints",
        lambda: ["http://192.168.50.35:8188", "https://gateway.example.com/comfy", "http://Comfy.Local"],
    )
    assert comfyui_connections.comfyui_destinations() == {
        ("192.168.50.35", 8188),
        ("gateway.example.com", 443),
        ("comfy.local", 80),
    }
