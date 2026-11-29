"""Production workflow docs must be indistinguishable from an unknown route.

The workflow image serves ``cosmaneura_scribe.main:app`` with uvicorn. FastAPI's
default OpenAPI, Swagger UI, ReDoc, and OAuth redirect routes are outside the
Entra dependency used by clinical routes. These tests send no Entra token and
require each of those routes, including slash and percent-encoded spellings, to
match the not-found response of a path the app does not define.

They fail while those default routes are still registered.
"""

from __future__ import annotations

import socket
import threading
import time
from collections.abc import Iterator

import pytest
import uvicorn
from cosmaneura_scribe.main import app
from fastapi.testclient import TestClient

UNKNOWN_PATH = "/not-a-workflow-route"
SCHEMA_PATHS = (
    "/openapi.json",
    "/docs",
    "/redoc",
    "/docs/oauth2-redirect",
)
# Spellings uvicorn unquotes before routing. A block that compares the raw
# request target to the canonical path still serves the schema for these.
ENCODED_SCHEMA_PATHS = (
    "/%6Fpenapi.json",
    "/%64ocs",
    "/%72edoc",
    "/docs/%6Fauth2-redirect",
)
CLINICAL_SCHEMA_MARKERS = (
    "/v1/consents",
    "/v1/sessions",
    "/v1/sessions/{session_id}/transcript",
    "/v1/sessions/{session_id}/chunks/upload-grant",
    "Idempotency-Key",
    "X-Tenant-ID",
    "ConsentCreate",
    "CaptureSession",
    "AudioUploadGrant",
    "Transcript",
)
_PLACEHOLDER_AUTHORIZATION = "Bearer placeholder"


def _not_found_body(body: bytes) -> None:
    assert body == b'{"detail":"Not Found"}'
    for marker in CLINICAL_SCHEMA_MARKERS:
        assert marker.encode() not in body


def _assert_hidden(status: int, body: bytes, *, method: str, target: str) -> None:
    assert status == 404, (
        f"{method} {target} returned {status}, not 404. body starts {body[:240]!r}"
    )
    if method != "HEAD":
        _not_found_body(body)


@pytest.fixture
def workflow_client() -> Iterator[TestClient]:
    with TestClient(app, follow_redirects=False) as client:
        yield client


@pytest.mark.parametrize("path", SCHEMA_PATHS)
def test_get_without_token_matches_unknown_route(workflow_client: TestClient, path: str) -> None:
    unknown = workflow_client.get(UNKNOWN_PATH)
    response = workflow_client.get(path)
    _assert_hidden(unknown.status_code, unknown.content, method="GET", target=UNKNOWN_PATH)
    _assert_hidden(response.status_code, response.content, method="GET", target=path)
    assert response.content == unknown.content


@pytest.mark.parametrize("path", SCHEMA_PATHS)
def test_head_without_token_matches_unknown_route(workflow_client: TestClient, path: str) -> None:
    unknown = workflow_client.head(UNKNOWN_PATH)
    response = workflow_client.head(path)
    _assert_hidden(unknown.status_code, unknown.content, method="HEAD", target=UNKNOWN_PATH)
    _assert_hidden(response.status_code, response.content, method="HEAD", target=path)


@pytest.mark.parametrize("path", SCHEMA_PATHS)
def test_trailing_slash_without_token_matches_unknown_route(
    workflow_client: TestClient, path: str
) -> None:
    unknown = workflow_client.get(f"{UNKNOWN_PATH}/")
    response = workflow_client.get(f"{path}/")
    _assert_hidden(unknown.status_code, unknown.content, method="GET", target=f"{UNKNOWN_PATH}/")
    _assert_hidden(response.status_code, response.content, method="GET", target=f"{path}/")
    assert response.content == unknown.content


@pytest.mark.parametrize("path", SCHEMA_PATHS)
def test_placeholder_authorization_does_not_reveal_schema(
    workflow_client: TestClient, path: str
) -> None:
    response = workflow_client.get(path, headers={"Authorization": _PLACEHOLDER_AUTHORIZATION})
    _assert_hidden(response.status_code, response.content, method="GET", target=path)
    assert "www-authenticate" not in {name.lower() for name in response.headers}


def _read_http(
    port: int,
    method: str,
    target: str,
    headers: tuple[tuple[str, str], ...] = (),
) -> tuple[int, bytes]:
    lines = [f"{method} {target} HTTP/1.1", "Host: 127.0.0.1", "Connection: close"]
    lines.extend(f"{name}: {value}" for name, value in headers)
    message = ("\r\n".join(lines) + "\r\n\r\n").encode("ascii")
    with socket.create_connection(("127.0.0.1", port), timeout=10) as sock:
        sock.settimeout(10)
        sock.sendall(message)
        chunks: list[bytes] = []
        while True:
            try:
                data = sock.recv(65536)
            except TimeoutError:
                break
            if not data:
                break
            chunks.append(data)
    raw = b"".join(chunks)
    header_blob, _, body = raw.partition(b"\r\n\r\n")
    header_lines = header_blob.decode("iso-8859-1").split("\r\n")
    status = int(header_lines[0].split(" ", 2)[1])
    parsed: dict[str, str] = {}
    for line in header_lines[1:]:
        name, _, value = line.partition(":")
        parsed[name.lower()] = value.strip()
    if "chunked" in parsed.get("transfer-encoding", "").lower():
        body = _decode_chunked(body)
    return status, body


def _decode_chunked(body: bytes) -> bytes:
    decoded = bytearray()
    remaining = body
    while remaining:
        line, _, remaining = remaining.partition(b"\r\n")
        size_text = line.split(b";", 1)[0]
        size = int(size_text, 16)
        if size == 0:
            break
        decoded.extend(remaining[:size])
        remaining = remaining[size + 2 :]
    return bytes(decoded)


@pytest.fixture(scope="module")
def workflow_server() -> Iterator[int]:
    config = uvicorn.Config(
        "cosmaneura_scribe.main:app",
        host="127.0.0.1",
        port=0,
        log_level="warning",
        access_log=False,
    )
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, name="workflow-schema-server", daemon=True)
    thread.start()
    deadline = time.monotonic() + 20
    while not server.started:
        if not thread.is_alive() or time.monotonic() > deadline:
            server.should_exit = True
            thread.join(timeout=5)
            raise RuntimeError("workflow uvicorn server did not start")
        time.sleep(0.05)
    listeners = server.servers[0].sockets
    assert listeners is not None
    port = int(listeners[0].getsockname()[1])
    try:
        yield port
    finally:
        server.should_exit = True
        thread.join(timeout=10)


@pytest.mark.parametrize("method", ["GET", "HEAD"])
@pytest.mark.parametrize("target", SCHEMA_PATHS)
def test_uvicorn_serves_schema_paths_as_not_found(
    workflow_server: int, method: str, target: str
) -> None:
    unknown_status, unknown_body = _read_http(workflow_server, method, UNKNOWN_PATH)
    status, body = _read_http(workflow_server, method, target)
    _assert_hidden(unknown_status, unknown_body, method=method, target=UNKNOWN_PATH)
    _assert_hidden(status, body, method=method, target=target)
    if method != "HEAD":
        assert body == unknown_body


@pytest.mark.parametrize("target", SCHEMA_PATHS)
def test_uvicorn_trailing_slash_is_not_found(workflow_server: int, target: str) -> None:
    status, body = _read_http(workflow_server, "GET", f"{target}/")
    _assert_hidden(status, body, method="GET", target=f"{target}/")


@pytest.mark.parametrize("target", ENCODED_SCHEMA_PATHS)
def test_uvicorn_percent_decoded_schema_path_is_not_found(
    workflow_server: int, target: str
) -> None:
    status, body = _read_http(workflow_server, "GET", target)
    _assert_hidden(status, body, method="GET", target=target)


def test_uvicorn_placeholder_authorization_does_not_reveal_openapi(workflow_server: int) -> None:
    status, body = _read_http(
        workflow_server,
        "GET",
        "/openapi.json",
        headers=(("Authorization", _PLACEHOLDER_AUTHORIZATION),),
    )
    _assert_hidden(status, body, method="GET", target="/openapi.json")
