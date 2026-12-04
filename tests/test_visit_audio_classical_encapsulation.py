"""New visit-audio and translation-job keys must not be RSA-OAEP-only.

These tests fail while a stored wrapped key is an RSA-OAEP-SHA-256 ciphertext
under the published RSA-3072 modulus. They pass when a new encapsulation is
ML-KEM-1024, or a hybrid of ML-KEM-1024 and RSA-OAEP-SHA-256:

- ML-KEM-1024 ciphertext is 1568 bytes. Its 32-byte shared secret is the AES key.
- Hybrid bytes are that ciphertext followed by a 384-byte RSA-OAEP-SHA-256
  ciphertext of (AES key XOR shared secret).

`ml_kem_1024_encapsulation_key` is the unpadded base64url form of the 1568-byte
ML-KEM-1024 encapsulation key, except on the translation-job provider below,
where the same field is the raw 1568 bytes. Factoring the RSA modulus is
modeled by holding the matching RSA private key. That key alone must not open
the payload.

The database gates that store the same 512-character RSA ciphertext are
`session_audio_keys.wrapped_dek` (alembic 0006) and
`encrypted_translation_jobs.wrapped_dek` (alembic 0018). A later migration has
to widen both and drop `char_length(wrapped_dek) = 512`.
"""

from __future__ import annotations

import asyncio
import base64
import json
import re
from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from alembic.config import Config
from alembic.script import ScriptDirectory
from azure.core.credentials import AccessToken
from cosmaneura_scribe.audio_assembly import KeyVaultSessionKeyUnwrapper
from cosmaneura_scribe.audio_keys import KeyVaultAudioEncryptionKeyProvider
from cosmaneura_scribe.schemas import (
    AudioEncryptionPublicKey,
    RsaPublicJwk,
    SessionAudioKey,
    SessionAudioKeyCreate,
)
from cosmaneura_scribe.translation_job_encryption import (
    TranslationJobCipher,
    _aad,
    job_metadata,
)
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from cryptography.hazmat.primitives.asymmetric.mlkem import MLKEM1024PrivateKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from pydantic import ValidationError
from test_translation_execution_v1 import _reserved_record

ML_KEM_1024_BYTES = 1568
RSA_OAEP_256_BYTES = 384
HYBRID_BYTES = ML_KEM_1024_BYTES + RSA_OAEP_256_BYTES
HYBRID_B64_CHARS = 2603
_KEY_ID = "https://scribe-test.vault.azure.net/keys/scribe-audio"
_TABLES = ("session_audio_keys", "encrypted_translation_jobs")


def _base64url(value: bytes) -> str:
    return base64.urlsafe_b64encode(value).rstrip(b"=").decode("ascii")


def _base64url_decode(value: str) -> bytes:
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))


def _rsa_modulus(private_key: rsa.RSAPrivateKey) -> str:
    return _base64url(private_key.public_key().public_numbers().n.to_bytes(384))


def _oaep() -> padding.OAEP:
    return padding.OAEP(mgf=padding.MGF1(hashes.SHA256()), algorithm=hashes.SHA256(), label=None)


class _VaultCredential:
    async def get_token(self, *scopes: str, **kwargs: object) -> AccessToken:
        del scopes, kwargs
        return AccessToken("vault-token", 4_000_000_000)

    async def close(self) -> None:
        return None


def test_published_audio_key_carries_ml_kem_1024_encapsulation_key() -> None:
    private = rsa.generate_private_key(public_exponent=65537, key_size=3072)
    encapsulation_key = MLKEM1024PrivateKey.generate().public_key().public_bytes_raw()
    encoded_key = _base64url(encapsulation_key)
    accepted = False
    for payload in (
        {
            "key_version": "synthetic-v1",
            "algorithm": "ML-KEM-1024",
            "ml_kem_1024_encapsulation_key": encoded_key,
        },
        {
            "key_version": "synthetic-v1",
            "algorithm": "ML-KEM-1024+RSA-OAEP-256",
            "ml_kem_1024_encapsulation_key": encoded_key,
            "public_jwk": {
                "kty": "RSA",
                "n": _rsa_modulus(private),
                "e": "AQAB",
                "alg": "RSA-OAEP-256",
                "ext": True,
                "key_ops": ["wrapKey"],
            },
        },
    ):
        try:
            published = AudioEncryptionPublicKey.model_validate(payload)
        except ValidationError:
            continue
        dumped = published.model_dump(mode="json")
        if dumped.get("algorithm") == payload["algorithm"] and (
            dumped.get("ml_kem_1024_encapsulation_key") == encoded_key
        ):
            accepted = True
            break
    assert accepted, "audio encryption key schema rejects an ML-KEM-1024 encapsulation key"


def test_session_audio_key_schema_accepts_ml_kem_or_hybrid_ciphertext() -> None:
    for size in (ML_KEM_1024_BYTES, HYBRID_BYTES):
        created = SessionAudioKeyCreate(
            key_version="synthetic-v1",
            wrapped_dek=_base64url(b"\x11" * size),
        )
        assert len(_base64url_decode(created.wrapped_dek)) == size


def test_migrated_wrapped_dek_columns_fit_ml_kem_ciphertext() -> None:
    root = Path(__file__).resolve().parents[1]
    script = ScriptDirectory.from_config(Config(str(root / "alembic.ini")))
    revisions = list(script.walk_revisions(base="base", head="heads"))
    revisions.reverse()
    limits: dict[str, int] = dict.fromkeys(_TABLES, 0)
    exact: dict[str, int | None] = dict.fromkeys(_TABLES, None)
    for revision in revisions:
        source = Path(revision.path).read_text()
        for table in _TABLES:
            if table not in source:
                continue
            created = re.search(
                rf"{table}[\s\S]{{0,2500}}?wrapped_dek\s+varchar\((\d+)\)",
                source,
            )
            if created:
                limits[table] = int(created.group(1))
            altered = re.search(
                rf"ALTER TABLE[^\n;]*{table}[\s\S]{{0,400}}?wrapped_dek\s+TYPE\s+"
                r"(text|varchar\((\d+)\))",
                source,
                re.IGNORECASE,
            )
            if altered:
                limits[table] = int(altered.group(2) or 1_000_000)
                exact[table] = None
            equality = re.search(r"char_length\(wrapped_dek\)\s*=\s*(\d+)", source)
            if equality:
                exact[table] = int(equality.group(1))
            ceiling = re.search(r"char_length\(wrapped_dek\)\s*<=\s*(\d+)", source)
            if ceiling:
                exact[table] = None
                limits[table] = max(limits[table], int(ceiling.group(1)))
            if "DROP CONSTRAINT" in source and "wrapped_dek" in source:
                exact[table] = None
    for table in _TABLES:
        effective = exact[table] if exact[table] is not None else limits[table]
        assert effective >= HYBRID_B64_CHARS, table


@pytest.mark.asyncio
async def test_key_provider_publishes_ml_kem_1024_encapsulation_key() -> None:
    encapsulation_key = MLKEM1024PrivateKey.generate().public_key().public_bytes_raw()
    encoded_key = _base64url(encapsulation_key)
    modulus = _base64url(b"\x80" + b"m" * 383)

    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "attributes": {"enabled": True},
                "key": {
                    "kid": f"{_KEY_ID}/version-1",
                    "kty": "RSA",
                    "key_ops": ["wrapKey", "unwrapKey"],
                    "n": modulus,
                    "e": "AQAB",
                    "ml_kem_1024_encapsulation_key": encoded_key,
                },
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        provider = KeyVaultAudioEncryptionKeyProvider(
            configured_key_id=_KEY_ID,
            credential=_VaultCredential(),
            client=client,
        )
        published = await provider.get_public_key()
        await provider.close()

    dumped = published.model_dump(mode="json")
    assert dumped.get("algorithm") in {"ML-KEM-1024", "ML-KEM-1024+RSA-OAEP-256"}
    assert dumped.get("ml_kem_1024_encapsulation_key") == encoded_key


@pytest.mark.asyncio
async def test_unwrap_recovers_ml_kem_1024_shared_secret() -> None:
    kem = MLKEM1024PrivateKey.generate()
    shared_secret, ciphertext = kem.public_key().encapsulate()
    assert len(ciphertext) == ML_KEM_1024_BYTES
    assert len(shared_secret) == 32
    audio_key = SessionAudioKey(
        session_id=uuid4(),
        key_version="version-1",
        wrapped_dek=_base64url(ciphertext),
        created_at=datetime.now(UTC),
    )

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        if body.get("alg") != "ML-KEM-1024":
            return httpx.Response(400, json={})
        try:
            secret = kem.decapsulate(_base64url_decode(body["value"]))
        except (KeyError, TypeError, ValueError):
            return httpx.Response(400, json={})
        return httpx.Response(200, json={"value": _base64url(secret)})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        unwrapper = KeyVaultSessionKeyUnwrapper(
            configured_key_id=_KEY_ID,
            credential=_VaultCredential(),
            client=client,
        )
        content_key = await unwrapper.unwrap(audio_key)
        await unwrapper.close()

    assert bytes(content_key) == shared_secret


class _EncapsulationKey:
    def __init__(self, private_key: rsa.RSAPrivateKey, encapsulation_key: bytes) -> None:
        self.key_version = "synthetic_local_v1"
        self.algorithm = "ML-KEM-1024"
        self.ml_kem_1024_encapsulation_key = encapsulation_key
        self.public_jwk = RsaPublicJwk(n=_rsa_modulus(private_key), e="AQAB")


class _KeyProvider:
    def __init__(self, private_key: rsa.RSAPrivateKey, encapsulation_key: bytes) -> None:
        self.private_key = private_key
        self.published = _EncapsulationKey(private_key, encapsulation_key)

    async def get_public_key(self) -> _EncapsulationKey:
        return self.published

    def versioned_key_id(self, key_version: str) -> str | None:
        del key_version
        return None

    async def close(self) -> None:
        return None


class _UnusedUnwrapper:
    async def unwrap(self, audio_key: SessionAudioKey) -> bytearray:
        del audio_key
        raise AssertionError("sealing a job must not unwrap")

    async def close(self) -> None:
        return None


def _rsa_slices_open(private_key: rsa.RSAPrivateKey, wrapped: bytes, opener) -> bool:
    slices = []
    if len(wrapped) >= RSA_OAEP_256_BYTES:
        slices = [wrapped[:RSA_OAEP_256_BYTES], wrapped[-RSA_OAEP_256_BYTES:]]
    for slice_bytes in slices:
        try:
            raw = private_key.decrypt(slice_bytes, _oaep())
        except ValueError:
            continue
        if opener(raw):
            return True
    return False


def _kem_opens(
    kem: MLKEM1024PrivateKey,
    private_key: rsa.RSAPrivateKey,
    wrapped: bytes,
    opener,
) -> bool:
    if len(wrapped) not in {ML_KEM_1024_BYTES, HYBRID_BYTES}:
        return False
    try:
        secret = kem.decapsulate(wrapped[:ML_KEM_1024_BYTES])
    except ValueError:
        return False
    if len(wrapped) == ML_KEM_1024_BYTES:
        return opener(secret)
    try:
        mask = private_key.decrypt(wrapped[ML_KEM_1024_BYTES:], _oaep())
    except ValueError:
        return False
    if len(mask) != len(secret):
        return False
    return opener(bytes(left ^ right for left, right in zip(secret, mask, strict=True)))


def test_translation_job_seal_is_not_opened_by_the_rsa_private_key() -> None:
    async def scenario() -> None:
        private_key = rsa.generate_private_key(public_exponent=65537, key_size=3072)
        kem = MLKEM1024PrivateKey.generate()
        provider = _KeyProvider(private_key, kem.public_key().public_bytes_raw())
        cipher = TranslationJobCipher(provider, _UnusedUnwrapper())
        record = _reserved_record()
        expiry = record.reserved_at + timedelta(days=14)
        envelope = await cipher.seal(record, expires_at=expiry)
        wrapped = _base64url_decode(envelope.wrapped_dek)
        aad = _aad(job_metadata(record, expiry), envelope.key_version, envelope.wrapped_dek)

        def opens(key: bytes) -> bool:
            if len(key) != 32:
                return False
            try:
                AESGCM(key).decrypt(envelope.nonce, envelope.ciphertext, aad)
            except InvalidTag:
                return False
            return True

        opened_by_rsa = _rsa_slices_open(private_key, wrapped, opens)
        opened_by_kem = _kem_opens(kem, private_key, wrapped, opens)
        assert opened_by_rsa is False
        assert opened_by_kem is True

    asyncio.run(scenario())
