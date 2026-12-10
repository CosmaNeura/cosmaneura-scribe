"""Session audio keys must not be recoverable from RSA-OAEP alone.

These tests fail while a visit recording's data key is wrapped only with
RSA-OAEP-256. They pass once the capture service accepts an ML-KEM-1024
encapsulation, or a hybrid of that encapsulation and RSA-OAEP-256, and unwraps
with ML-KEM-1024. AES-GCM remains the audio payload cipher.

A pure ML-KEM-1024 `wrapped_dek` is the unpadded base64url of a 1568-byte
FIPS 203 ciphertext. A hybrid `wrapped_dek` is that ciphertext concatenated
with a 384-byte RSA-OAEP-256 ciphertext, in either order, and the algorithm
is `ML-KEM-1024+RSA-OAEP-256`. RSA-OAEP decryption of the stored wrap must
not by itself yield the 32-byte AES key.

Not executed here, because this environment has no Apple Security framework
and no disposable PostgreSQL: the native recorder
(`NativeRecordingEncryption.create`, `NativeProviderRecordingService.publishedKey`,
`NativeProviderRecordingPublicKey.parse`), the standalone-provider copies of
those parsers, and the `session_audio_keys.wrapped_dek` length check in
`alembic/versions/0006_session_audio_keys.py`.
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import httpx
import pytest
from azure.core.credentials import AccessToken
from cosmaneura_scribe.audio_assembly import AudioAssemblyError, KeyVaultSessionKeyUnwrapper
from cosmaneura_scribe.audio_keys import (
    AudioEncryptionKeyUnavailable,
    KeyVaultAudioEncryptionKeyProvider,
)
from cosmaneura_scribe.main import app, get_audio_encryption_key_provider
from cosmaneura_scribe.schemas import (
    AudioEncryptionPublicKey,
    RsaPublicJwk,
    SessionAudioKey,
    SessionAudioKeyCreate,
)
from cosmaneura_scribe.translation_job_encryption import (
    TranslationJobCipher,
    TranslationJobStoreError,
    _aad,
    job_metadata,
)
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from cryptography.hazmat.primitives.asymmetric.mlkem import MLKEM1024PrivateKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from fastapi.testclient import TestClient
from pydantic import ValidationError
from test_translation_execution_v1 import _reserved_record

_OAEP = padding.OAEP(mgf=padding.MGF1(hashes.SHA256()), algorithm=hashes.SHA256(), label=None)
_ML_KEM_CIPHERTEXT_BYTES = 1568
_RSA_OAEP_CIPHERTEXT_BYTES = 384
_HYBRID_ALGORITHM = "ML-KEM-1024+RSA-OAEP-256"


def _base64url(value: bytes) -> str:
    return base64.urlsafe_b64encode(value).rstrip(b"=").decode("ascii")


def _rsa_key() -> rsa.RSAPrivateKey:
    return rsa.generate_private_key(public_exponent=65537, key_size=3072)


def _rsa_public_jwk(private: rsa.RSAPrivateKey) -> dict[str, object]:
    numbers = private.public_key().public_numbers()
    return {
        "kty": "RSA",
        "n": _base64url(numbers.n.to_bytes(384)),
        "e": "AQAB",
        "alg": "RSA-OAEP-256",
        "ext": True,
        "key_ops": ["wrapKey"],
    }


def _mlkem_ciphertext() -> bytes:
    _shared_secret, ciphertext = MLKEM1024PrivateKey.generate().public_key().encapsulate()
    assert len(ciphertext) == _ML_KEM_CIPHERTEXT_BYTES
    return ciphertext


def _rsa_oaep_wrap(private: rsa.RSAPrivateKey) -> bytes:
    wrapped = private.public_key().encrypt(os.urandom(32), _OAEP)
    assert len(wrapped) == _RSA_OAEP_CIPHERTEXT_BYTES
    return wrapped


def _accepted_session_key(payload: dict[str, object]) -> SessionAudioKey | None:
    try:
        return SessionAudioKey.model_validate(
            {
                "session_id": str(uuid4()),
                "created_at": datetime.now(UTC),
                **payload,
            }
        )
    except ValidationError:
        return None


def _pq_session_key_payloads(kem_ciphertext: bytes) -> tuple[dict[str, object], ...]:
    hybrid_prefix = kem_ciphertext + (b"\x02" * _RSA_OAEP_CIPHERTEXT_BYTES)
    hybrid_suffix = (b"\x02" * _RSA_OAEP_CIPHERTEXT_BYTES) + kem_ciphertext
    kem = _base64url(kem_ciphertext)
    return (
        {"key_version": "version-1", "wrapped_dek": kem, "algorithm": "ML-KEM-1024"},
        {"key_version": "version-1", "wrapped_dek": kem},
        {
            "key_version": "version-1",
            "wrapped_dek": _base64url(hybrid_prefix),
            "algorithm": _HYBRID_ALGORITHM,
        },
        {
            "key_version": "version-1",
            "wrapped_dek": _base64url(hybrid_suffix),
            "algorithm": _HYBRID_ALGORITHM,
        },
    )


def _first_pq_session_key(kem_ciphertext: bytes) -> SessionAudioKey | None:
    for payload in _pq_session_key_payloads(kem_ciphertext):
        accepted = _accepted_session_key(payload)
        if accepted is not None:
            return accepted
    return None


def _rsa_oaep_dek(private: rsa.RSAPrivateKey, wrapped: bytes) -> bytes | None:
    candidates = [wrapped]
    if len(wrapped) >= _RSA_OAEP_CIPHERTEXT_BYTES:
        candidates.append(wrapped[:_RSA_OAEP_CIPHERTEXT_BYTES])
        candidates.append(wrapped[-_RSA_OAEP_CIPHERTEXT_BYTES:])
    for candidate in candidates:
        if len(candidate) != _RSA_OAEP_CIPHERTEXT_BYTES:
            continue
        try:
            plain = private.decrypt(candidate, _OAEP)
        except ValueError:
            continue
        if len(plain) == 32:
            return plain
    return None


class _VaultCredential:
    def __init__(self) -> None:
        self.closed = False

    async def get_token(self, *scopes: str, **kwargs: object) -> AccessToken:
        del scopes, kwargs
        return AccessToken("synthetic-vault-token", 4_000_000_000)

    async def close(self) -> None:
        self.closed = True


class _RecordingKeyProvider:
    """Publishes whichever audio-key contract the schema currently allows."""

    def __init__(self, private: rsa.RSAPrivateKey, kem_public: bytes) -> None:
        self._private = private
        self._kem_public = kem_public

    async def get_public_key(self) -> AudioEncryptionPublicKey:
        rsa_jwk = _rsa_public_jwk(self._private)
        kem_pub = _base64url(self._kem_public)
        candidates = (
            {
                "key_version": "version-1",
                "algorithm": "ML-KEM-1024",
                "public_jwk": {
                    "kty": "ML-KEM",
                    "alg": "ML-KEM-1024",
                    "pub": kem_pub,
                    "ext": True,
                    "key_ops": ["encapsulate"],
                },
            },
            {
                "key_version": "version-1",
                "algorithm": _HYBRID_ALGORITHM,
                "public_jwk": {**rsa_jwk, "ml_kem_pub": kem_pub},
            },
            {
                "key_version": "version-1",
                "algorithm": "RSA-OAEP-256",
                "public_jwk": rsa_jwk,
            },
        )
        for payload in candidates:
            try:
                return AudioEncryptionPublicKey.model_validate(payload)
            except ValidationError:
                continue
        raise AudioEncryptionKeyUnavailable("audio_encryption_key_unavailable")

    def versioned_key_id(self, key_version: str) -> str | None:
        if key_version != "version-1":
            return None
        return "https://scribe-test.vault.azure.net/keys/audio-encryption/version-1"

    async def close(self) -> None:
        return None


def _headers(tenant_id: object, key: str) -> dict[str, str]:
    return {"X-Tenant-ID": str(tenant_id), "Idempotency-Key": key}


def _open_session(client: TestClient, tenant_id: object) -> str:
    identity = {
        "appointment_id": "synthetic-appointment-pq",
        "practitioner_id": "synthetic-practitioner-pq",
        "patient_id": "synthetic-patient-pq",
        "modality": "virtual",
    }
    suffix = uuid4().hex
    consent = client.post(
        "/v1/consents",
        headers=_headers(tenant_id, f"pq-consent-{suffix}"),
        json={
            **identity,
            "participant_regions": ["FL"],
            "method": "pre_visit_form",
            "all_parties_consented": True,
            "granted_at": datetime.now(UTC).isoformat(),
        },
    )
    assert consent.status_code == 201
    session = client.post(
        "/v1/sessions",
        headers=_headers(tenant_id, f"pq-session-{suffix}"),
        json={**identity, "consent_record_id": consent.json()["id"]},
    )
    assert session.status_code == 201
    return str(session.json()["id"])


def test_session_audio_key_schema_accepts_ml_kem_1024_encapsulation() -> None:
    accepted = _first_pq_session_key(_mlkem_ciphertext())
    assert accepted is not None


def test_session_audio_key_schema_rejects_rsa_oaep_wrap_of_the_dek() -> None:
    private = _rsa_key()
    wrapped = _base64url(_rsa_oaep_wrap(private))
    with pytest.raises(ValidationError):
        SessionAudioKeyCreate(key_version="version-1", wrapped_dek=wrapped)


def test_audio_encryption_public_key_schema_accepts_ml_kem_1024() -> None:
    private = _rsa_key()
    kem_public = MLKEM1024PrivateKey.generate().public_key().public_bytes_raw()
    provider = _RecordingKeyProvider(private, kem_public)
    try:
        published = asyncio.run(provider.get_public_key())
    except AudioEncryptionKeyUnavailable:
        published = None
    assert published is not None
    algorithm = published.algorithm
    assert "ML-KEM-1024" in algorithm


@pytest.mark.asyncio
async def test_key_vault_publication_does_not_offer_rsa_oaep_256_alone() -> None:
    private = _rsa_key()
    modulus = _rsa_public_jwk(private)["n"]

    def handler(request: httpx.Request) -> httpx.Response:
        del request
        return httpx.Response(
            200,
            json={
                "attributes": {"enabled": True},
                "key": {
                    "kid": "https://scribe-test.vault.azure.net/keys/audio-encryption/version-1",
                    "kty": "RSA",
                    "key_ops": ["wrapKey", "unwrapKey"],
                    "n": modulus,
                    "e": "AQAB",
                },
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http_client:
        provider = KeyVaultAudioEncryptionKeyProvider(
            configured_key_id="https://scribe-test.vault.azure.net/keys/audio-encryption",
            credential=_VaultCredential(),
            client=http_client,
        )
        try:
            published = await provider.get_public_key()
        except AudioEncryptionKeyUnavailable:
            return
        finally:
            await provider.close()
    algorithm = published.algorithm
    assert "ML-KEM-1024" in algorithm


@pytest.mark.asyncio
async def test_key_vault_unwrap_uses_ml_kem_1024() -> None:
    audio_key = _first_pq_session_key(_mlkem_ciphertext())
    if audio_key is None:
        audio_key = _accepted_session_key(
            {"key_version": "version-1", "wrapped_dek": _base64url(_rsa_oaep_wrap(_rsa_key()))}
        )
    assert audio_key is not None
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json={"value": _base64url(b"k" * 32)})

    content_key: bytearray | None = None
    try:
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http_client:
            unwrapper = KeyVaultSessionKeyUnwrapper(
                configured_key_id="https://scribe-test.vault.azure.net/keys/scribe-audio",
                credential=_VaultCredential(),
                client=http_client,
            )
            try:
                content_key = await unwrapper.unwrap(audio_key)
            except AudioAssemblyError:
                pytest.fail("unwrap rejected the encapsulated session key")
            finally:
                await unwrapper.close()
        assert len(content_key) == 32
        algorithms = [str(json.loads(request.content)["alg"]) for request in seen]
        if algorithms:
            assert any("ML-KEM-1024" in algorithm for algorithm in algorithms), algorithms
        else:
            decoded = base64.urlsafe_b64decode(
                audio_key.wrapped_dek + "=" * (-len(audio_key.wrapped_dek) % 4)
            )
            assert len(decoded) != _RSA_OAEP_CIPHERTEXT_BYTES
    finally:
        if content_key is not None:
            content_key[:] = bytes(len(content_key))


def test_bind_session_audio_key_rejects_rsa_oaep_wrap(
    client: TestClient,
) -> None:
    private = _rsa_key()
    kem_public = MLKEM1024PrivateKey.generate().public_key().public_bytes_raw()
    app.dependency_overrides[get_audio_encryption_key_provider] = lambda: _RecordingKeyProvider(
        private, kem_public
    )
    try:
        tenant_id = uuid4()
        session_id = _open_session(client, tenant_id)
        response = client.post(
            f"/v1/sessions/{session_id}/audio-key",
            headers=_headers(tenant_id, f"pq-bind-rsa-{uuid4().hex}"),
            json={
                "key_version": "version-1",
                "wrapped_dek": _base64url(_rsa_oaep_wrap(private)),
            },
        )
    finally:
        app.dependency_overrides.pop(get_audio_encryption_key_provider, None)
    assert response.status_code == 422


def test_bind_session_audio_key_stores_ml_kem_encapsulation(
    client: TestClient,
) -> None:
    private = _rsa_key()
    kem_public = MLKEM1024PrivateKey.generate().public_key().public_bytes_raw()
    kem_ciphertext = _mlkem_ciphertext()
    app.dependency_overrides[get_audio_encryption_key_provider] = lambda: _RecordingKeyProvider(
        private, kem_public
    )
    try:
        tenant_id = uuid4()
        session_id = _open_session(client, tenant_id)
        statuses = [
            client.post(
                f"/v1/sessions/{session_id}/audio-key",
                headers=_headers(tenant_id, f"pq-bind-kem-{uuid4().hex}"),
                json=payload,
            ).status_code
            for payload in _pq_session_key_payloads(kem_ciphertext)
        ]
    finally:
        app.dependency_overrides.pop(get_audio_encryption_key_provider, None)
    assert 201 in statuses


class _RsaPublishedKey:
    """The classical public key the capture service publishes today."""

    def __init__(self, private: rsa.RSAPrivateKey) -> None:
        self._private = private

    async def get_public_key(self) -> AudioEncryptionPublicKey:
        numbers = self._private.public_key().public_numbers()
        return AudioEncryptionPublicKey(
            key_version="synthetic_local_v1",
            public_jwk=RsaPublicJwk(
                n=_base64url(numbers.n.to_bytes(384)),
                e="AQAB",
            ),
        )

    def versioned_key_id(self, key_version: str) -> str | None:
        del key_version
        return None

    async def close(self) -> None:
        return None


def test_translation_job_seal_is_not_recoverable_by_rsa_oaep_alone() -> None:
    asyncio.run(_translation_job_is_not_rsa_alone())


async def _translation_job_is_not_rsa_alone() -> None:
    private = _rsa_key()
    keys = _RsaPublishedKey(private)
    cipher = TranslationJobCipher(keys, keys)
    record = _reserved_record()
    expiry = record.reserved_at + timedelta(days=14)
    try:
        envelope = await cipher.seal(record, expires_at=expiry)
    except TranslationJobStoreError:
        return
    wrapped = base64.urlsafe_b64decode(
        envelope.wrapped_dek + "=" * (-len(envelope.wrapped_dek) % 4)
    )
    recovered = _rsa_oaep_dek(private, wrapped)
    opens = False
    if recovered is not None:
        try:
            AESGCM(recovered).decrypt(
                envelope.nonce,
                envelope.ciphertext,
                _aad(job_metadata(record, expiry), envelope.key_version, envelope.wrapped_dek),
            )
            opens = True
        except InvalidTag:
            opens = False
    assert opens is False
