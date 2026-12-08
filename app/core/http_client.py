"""Shared asynchronous HTTP client lifecycle for outbound provider calls.

Every outbound call to ComfyUI-adjacent cloud providers (RunningHub,
Volcengine and Gemini.) must reuse this single
``httpx.AsyncClient`` instance instead of doing ``async with
httpx.AsyncClient(...) as client:`` per call. Creating a client per request
throws away connection pooling and keep-alive, forcing a fresh TCP/TLS
handshake for every outbound request.

``shared_http_client(timeout=..., follow_redirects=...)`` is a drop-in
replacement for ``httpx.AsyncClient(timeout=..., follow_redirects=...)`` at
call sites: it is an async context manager with the same ``async with ... as
client:`` shape, so call-site bodies do not need to change. Internally it
hands back a thin proxy bound to the process-wide shared client. The proxy
applies the call site's original timeout/follow_redirects as defaults on
``get``/``post``/``put``/``delete``/``patch``/``stream``, while still letting
individual calls override them exactly as before. No new connection or TLS
handshake is created, and ``__aexit__`` does not close the shared client.

A small number of call sites need a throwaway connection after a suspected
TLS/connection-level failure. They use ``new_outbound_http_client`` so the
fresh connection retains the same DNS-rebinding protection as the shared
client.
"""

from __future__ import annotations

import asyncio
import os
import socket
from collections.abc import Callable, Iterable
from types import TracebackType
from typing import Any

import httpcore
import httpx
from httpcore._backends.auto import AutoBackend

from app.config import (
    HTTP_CLIENT_KEEPALIVE_CONNECTIONS,
    HTTP_CLIENT_MAX_CONNECTIONS,
    HTTP_CLIENT_TIMEOUT_CONNECT_SECONDS,
    HTTP_CLIENT_TIMEOUT_POOL_SECONDS,
    HTTP_CLIENT_TIMEOUT_READ_SECONDS,
    HTTP_CLIENT_TIMEOUT_WRITE_SECONDS,
)
from app.core.logging import get_logger
from app.core.outbound import OutboundAddressError, resolve_public_host_addresses

logger = get_logger("http_client")
_CLIENT: httpx.AsyncClient | None = None
_UNSET = object()


class _PinnedNetworkBackend(httpcore.AsyncNetworkBackend):
    """Resolve, validate, then connect to the exact IP selected for this TCP socket."""

    def __init__(self, delegate: httpcore.AsyncNetworkBackend | None = None) -> None:
        self._delegate = delegate or AutoBackend()

    async def connect_tcp(self, host: str, port: int, timeout=None, local_address=None, socket_options=None):
        try:
            addresses = resolve_public_host_addresses(host, port)
        except OutboundAddressError as exc:
            raise httpcore.ConnectError(f"outbound destination rejected: {exc}") from exc
        last_error = None
        for address in addresses:
            try:
                return await self._delegate.connect_tcp(
                    address,
                    port,
                    timeout=timeout,
                    local_address=local_address,
                    socket_options=socket_options,
                )
            except (httpcore.ConnectError, httpcore.ConnectTimeout) as exc:
                last_error = exc
        assert last_error is not None
        raise last_error

    async def connect_unix_socket(self, path: str, timeout=None, socket_options=None):
        return await self._delegate.connect_unix_socket(path, timeout=timeout, socket_options=socket_options)

    async def sleep(self, seconds: float) -> None:
        await self._delegate.sleep(seconds)


class _PinnedAsyncHTTPTransport(httpx.AsyncHTTPTransport):
    """httpx transport backed by a DNS-pinning httpcore network backend."""

    def __init__(self, *, limits: httpx.Limits, network_backend: httpcore.AsyncNetworkBackend | None = None) -> None:
        super().__init__(limits=limits, trust_env=False)
        self._pool = httpcore.AsyncConnectionPool(
            max_connections=limits.max_connections,
            max_keepalive_connections=limits.max_keepalive_connections,
            keepalive_expiry=limits.keepalive_expiry,
            network_backend=network_backend or _PinnedNetworkBackend(),
        )


# ComfyUI servers normally live on a private network, so the public-address rule above cannot
# apply to them. Instead the egress target must be one of the host:port pairs of enabled
# ``comfyui`` connections. Those can only be edited with the API settings page permission.
# The provider is injected at startup (core must not import the AI repository) and, when
# absent, nothing is allowed.
ComfyUIDestinations = Callable[[], Iterable[tuple[str, int]]]
_COMFYUI_DESTINATIONS: ComfyUIDestinations | None = None
_COMFYUI_CLIENT: httpx.AsyncClient | None = None


def set_comfyui_destinations(provider: ComfyUIDestinations | None) -> None:
    """Install the callable returning the (host, port) pairs ComfyUI clients may reach."""
    global _COMFYUI_DESTINATIONS
    _COMFYUI_DESTINATIONS = provider


def _resolve_all_addresses(hostname: str, port: int) -> tuple[str, ...]:
    try:
        infos = socket.getaddrinfo(hostname, port, type=socket.SOCK_STREAM)
    except socket.gaierror as exc:
        raise OutboundAddressError("域名无法解析") from exc
    addresses = tuple(sorted({item[4][0] for item in infos}))
    if not addresses:
        raise OutboundAddressError("域名无法解析")
    return addresses


class _ComfyUINetworkBackend(_PinnedNetworkBackend):
    """Connect only to configured ComfyUI endpoints, pinned to the IP resolved for this socket.

    Private addresses are allowed here, but only for a host:port the operator has configured;
    any other destination (including other internal services) is refused.
    """

    def _lookup(self, host: str, port: int) -> tuple[str, ...]:
        provider = _COMFYUI_DESTINATIONS
        allowed = {(str(h).lower().rstrip("."), int(p)) for h, p in provider()} if provider else set()
        if (str(host).lower().rstrip("."), int(port)) not in allowed:
            raise OutboundAddressError("目标不是已启用的 ComfyUI 连接地址")
        return _resolve_all_addresses(host, port)

    async def connect_tcp(self, host: str, port: int, timeout=None, local_address=None, socket_options=None):
        try:
            # The allowlist is read from the database; keep that off the event loop.
            addresses = await asyncio.to_thread(self._lookup, host, port)
        except OutboundAddressError as exc:
            raise httpcore.ConnectError(f"outbound destination rejected: {exc}") from exc
        last_error = None
        for address in addresses:
            try:
                return await self._delegate.connect_tcp(
                    address,
                    port,
                    timeout=timeout,
                    local_address=local_address,
                    socket_options=socket_options,
                )
            except (httpcore.ConnectError, httpcore.ConnectTimeout) as exc:
                last_error = exc
        assert last_error is not None
        raise last_error


class HttpClientUnavailableError(RuntimeError):
    """The shared HTTP client has not been started."""


class _BoundHttpClient:
    """Proxy over the shared client that applies call-site default overrides.

    Mirrors the subset of ``httpx.AsyncClient`` surface actually used by
    call sites (``get``/``post``/``put``/``delete``/``patch``/``stream``/
    ``request``/``build_request``/``send``). Anything else (e.g. ``.headers``,
    ``.cookies``) is forwarded straight to the underlying shared client.
    """

    __slots__ = ("_client", "_timeout", "_follow_redirects")

    def __init__(self, client: httpx.AsyncClient, *, timeout: Any, follow_redirects: Any):
        self._client = client
        self._timeout = timeout
        self._follow_redirects = follow_redirects

    def _defaults(self, kwargs: dict) -> dict:
        if self._timeout is not _UNSET:
            kwargs.setdefault("timeout", self._timeout)
        if self._follow_redirects is not _UNSET:
            kwargs.setdefault("follow_redirects", self._follow_redirects)
        return kwargs

    def get(self, url, **kwargs):
        return self._client.get(url, **self._defaults(kwargs))

    def post(self, url, **kwargs):
        return self._client.post(url, **self._defaults(kwargs))

    def put(self, url, **kwargs):
        return self._client.put(url, **self._defaults(kwargs))

    def delete(self, url, **kwargs):
        return self._client.delete(url, **self._defaults(kwargs))

    def patch(self, url, **kwargs):
        return self._client.patch(url, **self._defaults(kwargs))

    def head(self, url, **kwargs):
        return self._client.head(url, **self._defaults(kwargs))

    def request(self, method, url, **kwargs):
        return self._client.request(method, url, **self._defaults(kwargs))

    def stream(self, method, url, **kwargs):
        return self._client.stream(method, url, **self._defaults(kwargs))

    def send(self, request, **kwargs):
        return self._client.send(request, **kwargs)

    def build_request(self, method, url, **kwargs):
        return self._client.build_request(method, url, **self._defaults(kwargs))

    def __getattr__(self, name: str) -> Any:
        return getattr(self._client, name)


class _SharedHttpClientContext:
    """Async context manager returning a call-scoped ``_BoundHttpClient``.

    ``async with shared_http_client(timeout=X, follow_redirects=Y) as client:``
    behaves like ``async with httpx.AsyncClient(timeout=X,
    follow_redirects=Y) as client:`` from the call site's perspective, except
    no connection/TLS handshake is created and ``__aexit__`` never closes the
    process-wide shared client.
    """

    __slots__ = ("_timeout", "_follow_redirects")

    def __init__(self, *, timeout: Any = _UNSET, follow_redirects: Any = _UNSET):
        self._timeout = timeout
        self._follow_redirects = follow_redirects

    async def __aenter__(self) -> _BoundHttpClient:
        return _BoundHttpClient(
            get_http_client(),
            timeout=self._timeout,
            follow_redirects=self._follow_redirects,
        )

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> None:
        return None


def shared_http_client(*, timeout: Any = _UNSET, follow_redirects: Any = _UNSET) -> _SharedHttpClientContext:
    """Drop-in replacement for ``httpx.AsyncClient(timeout=..., follow_redirects=...)``.

    Use exactly like the constructor it replaces::

        async with shared_http_client(timeout=30) as client:
            response = await client.get(url)

    ``timeout``/``follow_redirects`` become the defaults for calls made
    through the returned proxy; per-call ``timeout=``/``follow_redirects=``
    arguments still take precedence, matching the original behavior of a
    dedicated ``httpx.AsyncClient`` instance.
    """
    return _SharedHttpClientContext(timeout=timeout, follow_redirects=follow_redirects)


def new_outbound_http_client(
    *,
    timeout: Any,
    follow_redirects: bool = False,
    limits: httpx.Limits | None = None,
) -> httpx.AsyncClient:
    """Create an isolated outbound client with the standard egress safeguards.

    This is reserved for recovery paths that must discard a potentially bad
    pooled connection. Provider calls must not construct ``httpx.AsyncClient``
    directly, because direct transports can resolve a hostname again after the
    endpoint validator accepted it.
    """
    # Recovery callers can request an isolated single-connection client;
    # the process-wide client passes its configured pool limits explicitly.
    effective_limits = limits or httpx.Limits(max_connections=1, max_keepalive_connections=0)
    outbound_proxy = str(os.getenv("AI_OUTBOUND_PROXY", "")).strip()
    transport = (
        httpx.AsyncHTTPTransport(limits=effective_limits, proxy=outbound_proxy, trust_env=False)
        if outbound_proxy
        else _PinnedAsyncHTTPTransport(limits=effective_limits)
    )
    return httpx.AsyncClient(timeout=timeout, transport=transport, follow_redirects=follow_redirects)


async def open_http_client() -> httpx.AsyncClient:
    """Create the process-local shared client during application startup."""
    global _CLIENT
    if _CLIENT is not None:
        return _CLIENT

    limits = httpx.Limits(
        max_connections=HTTP_CLIENT_MAX_CONNECTIONS,
        max_keepalive_connections=HTTP_CLIENT_KEEPALIVE_CONNECTIONS,
    )
    client = new_outbound_http_client(
        timeout=httpx.Timeout(
            connect=HTTP_CLIENT_TIMEOUT_CONNECT_SECONDS,
            read=HTTP_CLIENT_TIMEOUT_READ_SECONDS,
            write=HTTP_CLIENT_TIMEOUT_WRITE_SECONDS,
            pool=HTTP_CLIENT_TIMEOUT_POOL_SECONDS,
        ),
        follow_redirects=False,
        limits=limits,
    )
    _CLIENT = client
    logger.info(
        "shared HTTP client opened",
        extra={
            "event": "http_client_opened",
            "max_connections": HTTP_CLIENT_MAX_CONNECTIONS,
            "max_keepalive_connections": HTTP_CLIENT_KEEPALIVE_CONNECTIONS,
        },
    )
    return client


def get_http_client() -> httpx.AsyncClient:
    """Module-level getter for non-route helper functions.

    Route handlers may also read ``request.app.state.http`` directly; both
    resolve to the same client instance.
    """
    client = _CLIENT
    if client is None:
        raise HttpClientUnavailableError("共享 HTTP 客户端尚未启动")
    return client


async def close_http_client() -> None:
    global _CLIENT
    client = _CLIENT
    _CLIENT = None
    if client is None:
        return
    await client.aclose()
    logger.info("shared HTTP client closed", extra={"event": "http_client_closed"})


async def open_comfyui_client() -> httpx.AsyncClient:
    """Create the process-local ComfyUI client (allowlisted private destinations, IP pinned).

    It ignores ``AI_OUTBOUND_PROXY``: the allowlist and pinning are enforced here, and ComfyUI
    addresses are typically not reachable through a public egress proxy.
    """
    global _COMFYUI_CLIENT
    if _COMFYUI_CLIENT is not None:
        return _COMFYUI_CLIENT
    limits = httpx.Limits(
        max_connections=HTTP_CLIENT_MAX_CONNECTIONS,
        max_keepalive_connections=HTTP_CLIENT_KEEPALIVE_CONNECTIONS,
    )
    _COMFYUI_CLIENT = httpx.AsyncClient(
        timeout=httpx.Timeout(
            connect=HTTP_CLIENT_TIMEOUT_CONNECT_SECONDS,
            read=HTTP_CLIENT_TIMEOUT_READ_SECONDS,
            write=HTTP_CLIENT_TIMEOUT_WRITE_SECONDS,
            pool=HTTP_CLIENT_TIMEOUT_POOL_SECONDS,
        ),
        transport=_PinnedAsyncHTTPTransport(limits=limits, network_backend=_ComfyUINetworkBackend()),
        follow_redirects=False,
    )
    logger.info("ComfyUI HTTP client opened", extra={"event": "comfyui_http_client_opened"})
    return _COMFYUI_CLIENT


def get_comfyui_client() -> httpx.AsyncClient:
    client = _COMFYUI_CLIENT
    if client is None:
        raise HttpClientUnavailableError("ComfyUI HTTP 客户端尚未启动")
    return client


async def close_comfyui_client() -> None:
    global _COMFYUI_CLIENT
    client = _COMFYUI_CLIENT
    _COMFYUI_CLIENT = None
    if client is None:
        return
    await client.aclose()
    logger.info("ComfyUI HTTP client closed", extra={"event": "comfyui_http_client_closed"})


def new_comfyui_http_client(*, timeout: Any) -> httpx.AsyncClient:
    """Throwaway ComfyUI client for synchronous helpers that call ``asyncio.run``.

    ``generate()`` runs in a worker thread and drives its own event loop. httpx connection pools
    hold locks bound to the loop that first used them, so the process-wide client cannot be
    shared across loops. This client has the same allowlist and IP pinning and is closed by the
    caller (``async with``).
    """
    return httpx.AsyncClient(
        timeout=timeout,
        transport=_PinnedAsyncHTTPTransport(
            limits=httpx.Limits(max_connections=1, max_keepalive_connections=0),
            network_backend=_ComfyUINetworkBackend(),
        ),
        follow_redirects=False,
    )
