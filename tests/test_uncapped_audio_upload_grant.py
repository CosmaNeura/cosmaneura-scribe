"""Upload credentials must not retain audio objects above the capture ceiling.

The Azure user-delegation SAS minted by ``AzureBlobAudioStorage`` is evaluated
with the rules of azure-storage-blob 12.30.0 and the Put Blob service limits
for the SAS ``sv`` version. A legal object at or under the route ceiling must
still be retainable. A larger object must not remain, including after chunk
registration and a second write with the same credential.
"""

from __future__ import annotations

import base64
from collections.abc import Iterator
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any
from urllib.parse import parse_qs, unquote, urlsplit
from uuid import UUID, uuid4

import pytest
from azure.storage.blob import UserDelegationKey, generate_blob_sas
from azure.storage.blob._models import BlobSasPermissions
from conftest import RepositoryBackend
from cosmaneura_scribe import storage as storage_module
from cosmaneura_scribe.capture_protocol_v1 import MAX_ENVELOPE_BYTES
from cosmaneura_scribe.main import app, get_audio_encryption_key_provider, get_audio_storage
from cosmaneura_scribe.schemas import (
    AudioEncryptionPublicKey,
    AudioUploadGrantRequest,
    CaptureChannel,
    RsaPublicJwk,
)
from cosmaneura_scribe.settings import Settings, get_settings
from cosmaneura_scribe.storage import AzureBlobAudioStorage, blob_name
from fastapi.testclient import TestClient

# Put Blob limits for service version 2019-12-12 and later. Earlier versions
# are smaller and still far above the capture ceiling.
_PUT_BLOB_MAX_BYTES = 5_000 * 1024 * 1024
_PUT_BLOCK_MAX_BYTES = 4_000 * 1024 * 1024
_MAX_BLOCKS = 50_000
_PUT_BLOCK_LIST_MAX_BYTES = _PUT_BLOCK_MAX_BYTES * _MAX_BLOCKS
_LEGACY_DECLARED_MAX_BYTES = 100_000_000
_PLACEHOLDER_DELEGATION_KEY = "cGxhY2Vob2xkZXItZGVsZWdhdGlvbi1rZXk="
_ACCOUNT_URL = "https://scribeaudio.blob.core.windows.net"


def _base64url(value: bytes) -> str:
    return base64.urlsafe_b64encode(value).rstrip(b"=").decode("ascii")


class CaptureKeyProvider:
    async def get_public_key(self) -> AudioEncryptionPublicKey:
        return AudioEncryptionPublicKey(
            key_version="capture-key-version",
            public_jwk=RsaPublicJwk(n=_base64url(b"\x80" + b"m" * 383), e="AQAB"),
        )

    def versioned_key_id(self, key_version: str) -> str | None:
        if key_version != "capture-key-version":
            return None
        return f"https://scribe-test.vault.azure.net/keys/audio/{key_version}"

    async def close(self) -> None:
        return None


@dataclass(frozen=True)
class MintedBlobSas:
    token: str
    container_name: str
    blob_name: str
    permission: str
    request_headers: dict[str, str]
    request_query: dict[str, str]


class BlockBlobWriteService:
    """Stand-in for the Blob service that receives the recorder's PUT.

    ``generate_blob_sas`` in azure-storage-blob 12.30.0 has no maximum-length
    parameter. Signed request headers, when present, require those exact
    header values. Put Blob on service version 2019-12-12 or later accepts a
    new block blob with create or write permission up to 5,000 MiB, and write
    permission also allows a block list up to 4,000 MiB times 50,000 blocks.
    """

    def __init__(self, client: TestClient) -> None:
        self._client = client
        self._minted: list[MintedBlobSas] = []
        self._lengths: dict[str, int] = {}

    def record(self, token: str, arguments: dict[str, Any]) -> None:
        headers = arguments.get("request_headers") or {}
        query = arguments.get("request_query_params") or {}
        self._minted.append(
            MintedBlobSas(
                token=token,
                container_name=arguments["container_name"],
                blob_name=arguments["blob_name"],
                permission=_permission_string(arguments.get("permission")),
                request_headers={str(key): str(value) for key, value in headers.items()},
                request_query={str(key): str(value) for key, value in query.items()},
            )
        )

    def retained(self, upload_url: str) -> int | None:
        identity = self._identity(upload_url)
        if identity is None:
            return self._lengths.get(upload_url)
        return self._lengths.get(identity)

    def commit(self, upload_url: str, content_length: int) -> int:
        minted = self._matching_mint(upload_url)
        if minted is not None or _is_blob_host(upload_url):
            return self._commit_sas(upload_url, content_length, minted)
        return self._commit_application(upload_url, content_length)

    def _commit_sas(
        self,
        upload_url: str,
        content_length: int,
        minted: MintedBlobSas | None,
    ) -> int:
        if minted is None:
            return 403
        parsed = urlsplit(upload_url)
        query = parse_qs(parsed.query)
        if not _sas_clock_valid(query):
            return 403
        identity = self._identity(upload_url)
        if identity is None or not _resource_matches(parsed.path, query, minted):
            return 403
        signed_headers = {key.lower(): value for key, value in minted.request_headers.items()}
        presented = {
            "content-length": str(content_length),
            "x-ms-blob-type": "BlockBlob",
        }
        for name, required in signed_headers.items():
            if presented.get(name) != required:
                return 403
        for name, required in minted.request_query.items():
            values = query.get(name)
            if values != [required]:
                return 403
        permission = _single(query, "sp") or minted.permission
        version = _single(query, "sv") or ""
        put_blob_max, block_list_max = _limits_for_service_version(version)
        if content_length > block_list_max or content_length < 0:
            return 413
        exists = identity in self._lengths
        single_put = content_length <= put_blob_max
        if exists and "w" not in permission:
            return 403
        if not exists and "c" not in permission and "w" not in permission:
            return 403
        if not single_put and "w" not in permission:
            return 413
        self._lengths[identity] = content_length
        return 201

    def _commit_application(self, upload_url: str, content_length: int) -> int:
        parsed = urlsplit(upload_url)
        target = parsed.path or "/"
        if parsed.query:
            target = f"{target}?{parsed.query}"
        response = self._client.put(
            target,
            content=_body_for(content_length),
            headers={
                "content-type": "application/octet-stream",
                "content-length": str(content_length),
                "x-ms-blob-type": "BlockBlob",
                "Idempotency-Key": f"upload-body-{content_length}-{uuid4().hex[:8]}",
            },
        )
        if response.status_code == 201:
            self._lengths[upload_url] = content_length
        return response.status_code

    def _matching_mint(self, upload_url: str) -> MintedBlobSas | None:
        query = parse_qs(urlsplit(upload_url).query)
        for minted in self._minted:
            if parse_qs(minted.token) == query:
                return minted
        return None

    def _identity(self, upload_url: str) -> str | None:
        minted = self._matching_mint(upload_url)
        if minted is None:
            return None
        parsed = urlsplit(upload_url)
        query = parse_qs(parsed.query)
        if not _resource_matches(parsed.path, query, minted):
            return f"rejected:{parsed.path}"
        return f"/{minted.container_name}/{minted.blob_name}"


def _body_for(content_length: int) -> bytes | Iterator[bytes]:
    if content_length <= MAX_ENVELOPE_BYTES + 1:
        return b"\x00" * content_length

    def chunks() -> Iterator[bytes]:
        remaining = content_length
        block = b"\x00" * 65_536
        while remaining:
            take = block if remaining >= len(block) else block[:remaining]
            remaining -= len(take)
            yield take

    return chunks()


def _permission_string(permission: object) -> str:
    if isinstance(permission, BlobSasPermissions):
        return str(permission)
    return str(permission or "")


def _single(query: dict[str, list[str]], name: str) -> str | None:
    values = query.get(name)
    if not values:
        return None
    return values[0]


def _sas_clock_valid(query: dict[str, list[str]]) -> bool:
    now = datetime.now(UTC)
    start = _sas_time(_single(query, "st"))
    expiry = _sas_time(_single(query, "se"))
    if start is not None and now < start:
        return False
    return expiry is not None and now < expiry


def _sas_time(value: str | None) -> datetime | None:
    if value is None:
        return None
    try:
        parsed = datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ")
    except ValueError:
        return None
    return parsed.replace(tzinfo=UTC)


def _limits_for_service_version(version: str) -> tuple[int, int]:
    if version >= "2019-12-12":
        return _PUT_BLOB_MAX_BYTES, _PUT_BLOCK_LIST_MAX_BYTES
    if version >= "2016-05-31":
        return 256 * 1024 * 1024, 100 * 1024 * 1024 * _MAX_BLOCKS
    return 64 * 1024 * 1024, 4 * 1024 * 1024 * _MAX_BLOCKS


def _resource_matches(path: str, query: dict[str, list[str]], minted: MintedBlobSas) -> bool:
    resource = _single(query, "sr")
    blob_path = unquote(path)
    expected = f"/{minted.container_name}/{minted.blob_name}"
    if resource == "b":
        return blob_path == expected
    if resource == "c":
        return blob_path.startswith(f"/{minted.container_name}/")
    return False


def _is_blob_host(upload_url: str) -> bool:
    host = urlsplit(upload_url).hostname or ""
    return host.endswith(".blob.core.windows.net")


def _placeholder_delegation_key() -> UserDelegationKey:
    now = datetime.now(UTC)
    key = UserDelegationKey()
    key.signed_oid = "00000000-0000-4000-8000-000000000010"
    key.signed_tid = "00000000-0000-4000-8000-000000000011"
    key.signed_start = (now - timedelta(minutes=15)).strftime("%Y-%m-%dT%H:%M:%SZ")
    key.signed_expiry = (now + timedelta(hours=2)).strftime("%Y-%m-%dT%H:%M:%SZ")
    key.signed_service = "b"
    key.signed_version = "2026-06-06"
    key.value = _PLACEHOLDER_DELEGATION_KEY
    return key


def _azure_storage(
    monkeypatch: pytest.MonkeyPatch,
    service: BlockBlobWriteService,
) -> AzureBlobAudioStorage:
    storage = AzureBlobAudioStorage(
        Settings(
            storage_backend="azure",
            storage_account_url=_ACCOUNT_URL,
            storage_container_name="audio",
        )
    )
    key = _placeholder_delegation_key()

    async def delegation_key(*_args: object, **_kwargs: object) -> UserDelegationKey:
        return key

    storage._client.get_user_delegation_key = delegation_key  # type: ignore[method-assign]

    def recorded_generate_blob_sas(**arguments: Any) -> str:
        token = generate_blob_sas(**arguments)
        service.record(token, arguments)
        return token

    monkeypatch.setattr(storage_module, "generate_blob_sas", recorded_generate_blob_sas)
    return storage


def _headers(tenant_id: UUID, key: str | None = None) -> dict[str, str]:
    result = {"X-Tenant-ID": str(tenant_id)}
    if key is not None:
        result["Idempotency-Key"] = key
    return result


def _install_key_provider() -> None:
    app.dependency_overrides[get_audio_encryption_key_provider] = CaptureKeyProvider


def _capture_settings() -> Settings:
    return Settings(
        capture_protocol_enabled=True,
        repository_backend="postgres",
        database_url="postgresql+asyncpg://test.invalid/capture_test",
        database_ssl=False,
        workflow_authentication_enabled=True,
        entra_tenant_id=UUID("00000000-0000-4000-8000-000000000001"),
        workflow_api_audience="00000000-0000-4000-8000-000000000002",
        trusted_platform_client_id=UUID("00000000-0000-4000-8000-000000000003"),
    )


def _ready_session(client: TestClient, tenant_id: UUID, suffix: str) -> dict[str, Any]:
    identity = {
        "appointment_id": f"appointment-{suffix}",
        "practitioner_id": f"practitioner-{suffix}",
        "patient_id": f"patient-{suffix}",
        "modality": "in_person",
    }
    consent = client.post(
        "/v1/consents",
        headers=_headers(tenant_id, f"consent-{suffix}-0001"),
        json={
            **identity,
            "participant_regions": ["FL"],
            "method": "verbal_attestation",
            "all_parties_consented": True,
            "granted_at": datetime.now(UTC).isoformat(),
        },
    )
    assert consent.status_code == 201, consent.text
    session = client.post(
        "/v1/sessions",
        headers=_headers(tenant_id, f"session-{suffix}-0001"),
        json={**identity, "consent_record_id": consent.json()["id"]},
    )
    assert session.status_code == 201, session.text
    audio_key = client.post(
        f"/v1/sessions/{session.json()['id']}/audio-key",
        headers=_headers(tenant_id, f"audio-key-{suffix}-0001"),
        json={"key_version": "capture-key-version", "wrapped_dek": _base64url(b"w" * 384)},
    )
    assert audio_key.status_code == 201, audio_key.text
    return session.json()


def _sibling_url(upload_url: str) -> str:
    parsed = urlsplit(upload_url)
    sibling = parsed.path.rsplit("/", 1)[0] + f"/{uuid4()}.enc"
    return parsed._replace(path=sibling).geturl()


def _assert_ceiling(service: BlockBlobWriteService, upload_url: str, maximum: int) -> None:
    assert service.commit(upload_url, 1) == 201
    assert service.retained(upload_url) == 1
    assert service.commit(upload_url, maximum) == 201
    assert service.retained(upload_url) == maximum

    attacks = [maximum + 1]
    if service._matching_mint(upload_url) is not None or _is_blob_host(upload_url):
        attacks.extend([_PUT_BLOB_MAX_BYTES, _PUT_BLOB_MAX_BYTES + 1])
    for length in attacks:
        service.commit(upload_url, length)
    sibling = _sibling_url(upload_url)
    service.commit(sibling, maximum + 1)
    assert service.retained(sibling) is None

    for length in attacks:
        service.commit(upload_url, length)
    retained = service.retained(upload_url)
    assert retained is None or retained <= maximum
    assert retained not in attacks


def test_capture_upload_authorization_cannot_retain_blob_above_protocol_maximum(
    client: TestClient,
    repository_backend: RepositoryBackend,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    del repository_backend
    tenant_id = uuid4()
    service = BlockBlobWriteService(client)
    storage = _azure_storage(monkeypatch, service)
    app.dependency_overrides[get_settings] = _capture_settings
    app.dependency_overrides[get_audio_storage] = lambda: storage
    _install_key_provider()

    session = _ready_session(client, tenant_id, "uncapped-capture")
    lease = client.post(
        f"/v1/sessions/{session['id']}/capture-lease",
        headers=_headers(tenant_id, "lease-uncapped-capture-0001"),
        json={"protocol_version": "1.0"},
    )
    assert lease.status_code == 201, lease.text
    batch = client.post(
        f"/v1/sessions/{session['id']}/chunk-reservations",
        headers=_headers(tenant_id, "reserve-uncapped-capture-0001"),
        json={
            "protocol_version": "1.0",
            "capture_lease_id": lease.json()["lease_id"],
            "capture_lease_generation": lease.json()["generation"],
            "channel": "microphone",
            "first_sequence_number": 0,
            "count": 1,
        },
    )
    assert batch.status_code == 201, batch.text
    reservation = batch.json()["reservations"][0]
    authorized = client.post(
        f"/v1/sessions/{session['id']}/chunks/{reservation['object_id']}/upload-authorization",
        headers=_headers(tenant_id, "authorize-uncapped-capture-0001"),
        json={"protocol_version": "1.0"},
    )
    assert authorized.status_code == 201, authorized.text
    upload_url = authorized.json()["upload_url"]
    expected = blob_name(
        tenant_id,
        UUID(session["id"]),
        UUID(reservation["object_id"]),
        AudioUploadGrantRequest(sequence_number=0, channel=CaptureChannel.MICROPHONE),
    )
    assert unquote(urlsplit(upload_url).path).endswith(f"/{expected}")

    assert service.commit(upload_url, 1) == 201
    assert service.commit(upload_url, MAX_ENVELOPE_BYTES) == 201
    for length in (MAX_ENVELOPE_BYTES + 1, _PUT_BLOB_MAX_BYTES, _PUT_BLOB_MAX_BYTES + 1):
        service.commit(upload_url, length)

    declared = {
        "sequence_number": 0,
        "channel": "microphone",
        "object_id": reservation["object_id"],
        "sha256": "ab" * 32,
        "ciphertext_size_bytes": MAX_ENVELOPE_BYTES,
    }
    registered = client.post(
        f"/v1/sessions/{session['id']}/chunks",
        headers=_headers(tenant_id, "register-uncapped-capture-0001"),
        json=declared,
    )
    assert registered.status_code == 201, registered.text
    rejected = client.post(
        f"/v1/sessions/{session['id']}/chunks",
        headers=_headers(tenant_id, "register-uncapped-capture-0002"),
        json={**declared, "ciphertext_size_bytes": MAX_ENVELOPE_BYTES + 1, "sha256": "cd" * 32},
    )
    assert rejected.status_code in {409, 413, 422}

    _assert_ceiling(service, upload_url, MAX_ENVELOPE_BYTES)


def test_legacy_upload_grant_cannot_retain_blob_above_declared_maximum(
    client: TestClient,
    repository_backend: RepositoryBackend,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    del repository_backend
    tenant_id = uuid4()
    service = BlockBlobWriteService(client)
    storage = _azure_storage(monkeypatch, service)
    app.dependency_overrides[get_audio_storage] = lambda: storage
    _install_key_provider()

    session = _ready_session(client, tenant_id, "uncapped-legacy")
    granted = client.post(
        f"/v1/sessions/{session['id']}/chunks/upload-grant",
        headers=_headers(tenant_id, "grant-uncapped-legacy-0001"),
        json={"sequence_number": 3, "channel": "mixed"},
    )
    assert granted.status_code == 201, granted.text
    body = granted.json()
    upload_url = body["upload_url"]
    expected = blob_name(
        tenant_id,
        UUID(session["id"]),
        UUID(body["object_id"]),
        AudioUploadGrantRequest(sequence_number=3, channel=CaptureChannel.MIXED),
    )
    assert unquote(urlsplit(upload_url).path).endswith(f"/{expected}")

    for length in (1, _LEGACY_DECLARED_MAX_BYTES):
        service.commit(upload_url, length)
    registered = client.post(
        f"/v1/sessions/{session['id']}/chunks",
        headers=_headers(tenant_id, "register-uncapped-legacy-0001"),
        json={
            "sequence_number": 3,
            "channel": "mixed",
            "object_id": body["object_id"],
            "sha256": "ef" * 32,
            "ciphertext_size_bytes": 4096,
        },
    )
    assert registered.status_code == 201, registered.text
    rejected = client.post(
        f"/v1/sessions/{session['id']}/chunks",
        headers=_headers(tenant_id, "register-uncapped-legacy-0002"),
        json={
            "sequence_number": 4,
            "channel": "mixed",
            "object_id": body["object_id"],
            "sha256": "12" * 32,
            "ciphertext_size_bytes": _LEGACY_DECLARED_MAX_BYTES + 1,
        },
    )
    assert rejected.status_code in {409, 413, 422}

    _assert_ceiling(service, upload_url, _LEGACY_DECLARED_MAX_BYTES)
