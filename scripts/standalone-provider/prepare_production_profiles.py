"""Project explicit owner inputs into receipt-bound build/runtime profiles.

No environment fallback, signing, credential creation, deployment or I/O beyond
one supplied ordinary JSON file and an exclusive output directory. A receipt
reference is not approval. Production remains unqualified pending the flight plan.
"""

from __future__ import annotations

import argparse
import base64
import json
import plistlib
import re
from pathlib import Path
from urllib.parse import urlparse

from packaging_guard import PRODUCTION_CORE, environment_marker, require_founder_unlock
from receiver_runtime import PRODUCTION_PROFILES, ReceiverConfiguration

# Configured Clerk host for production packages. Never decoded from a key.
PRODUCTION_CLERK_ORIGIN = "https://clerk.cosmaneura.com"

# CFBundleVersion: positive integer, optionally dotted (99 / 99.1 / 99.1.2).
IOS_BUILD_NUMBER_PATTERN = re.compile(r"[1-9]\d*(?:\.(?:0|[1-9]\d*)){0,2}")


def clerk_frontend_host(origin: str) -> str:
    host = urlparse(origin).hostname
    if not isinstance(host, str) or not host or "/" in host or "\\" in host:
        raise ValueError("production_profile_input_invalid")
    return host


def require_ios_build_number(value: object) -> str:
    """Fail closed: production iOS packaging requires an explicit CFBundleVersion."""
    if not isinstance(value, str) or not IOS_BUILD_NUMBER_PATTERN.fullmatch(value):
        raise ValueError(
            "ios_build_number required: positive integer CFBundleVersion "
            "(optionally dotted, up to 3 parts), e.g. 99 or 99.1"
        )
    return value


def nonsecret_build_receipt(
    *,
    build_number: str,
    auth_enabled: bool,
    frontend_origin: str,
    core_origin: str,
    scribe_production_organization_expected: bool,
) -> dict[str, object]:
    """Small package receipt: never includes keys, tokens, or secret material."""
    build_number = require_ios_build_number(build_number)
    return {
        "build_number": build_number,
        "auth_enabled": bool(auth_enabled),
        "clerk_frontend_host": clerk_frontend_host(frontend_origin),
        "environment_marker": environment_marker(core_origin),
        "scribe_production_organization_expected": bool(
            scribe_production_organization_expected
        ),
    }


def project(value: dict, *, enable_clients: bool = False) -> dict:
    if type(enable_clients) is not bool:
        raise ValueError("production_profile_input_invalid")
    if set(value) != {"schema", "receiver", "client", "desktop_helpers"} or value["schema"] != 1:
        raise ValueError("production_profile_input_invalid")
    receiver = value["receiver"]
    if not isinstance(receiver, dict) or receiver.get("enabled") is not False:
        raise ValueError("production_profile_input_invalid")
    # Require all activation bindings without creating an active runtime.
    config = ReceiverConfiguration.model_validate_json(json.dumps({**receiver, "enabled": True}))
    if config.profile not in PRODUCTION_PROFILES or config.production is None:
        raise ValueError("production_profile_input_invalid")
    if enable_clients and set(config.platforms) != {"ios", "desktop"}:
        raise ValueError("production_profile_input_invalid")
    client = value["client"]
    if not isinstance(client, dict) or set(client) != {
        "publishable_key",
        "upload_origin",
        "workspace_id",
    }:
        raise ValueError("production_profile_input_invalid")
    key, upload, workspace = (
        client[k] for k in ("publishable_key", "upload_origin", "workspace_id")
    )
    if (
        not isinstance(key, str)
        or not key.startswith("pk_live_")
        or len(key) > 1024
        or not isinstance(upload, str)
        or not re.fullmatch(r"https://[a-z0-9]{3,24}\.blob\.core\.windows\.net", upload)
        or workspace != str(config.beta_box_id)
        or workspace == "56f527ab-0caf-459b-bda9-cf7f0ca2f709"
    ):
        raise ValueError("production_profile_input_invalid")
    encoded = key[8:].replace("-", "+").replace("_", "/")
    if (
        base64.b64decode(encoded + "=" * ((4 - len(encoded) % 4) % 4), validate=True)
        != b"clerk.cosmaneura.com$"
    ):
        raise ValueError("production_profile_input_invalid")
    helpers = value["desktop_helpers"]
    if not isinstance(helpers, dict) or set(helpers) != {"auth", "audio", "presentation"}:
        raise ValueError("production_profile_input_invalid")
    for helper in helpers.values():
        store = isinstance(helper, dict) and helper.get("hashAlgorithm") == "macho-store-v1"
        if (
            not isinstance(helper, dict)
            or set(helper) != ({"path", "sha256", "hashAlgorithm"} if store else {"path", "sha256"})
            or not isinstance(helper["path"], str)
            or "\\" in helper["path"]
            or helper["path"].startswith("/")
            or any(part in {"", ".", ".."} for part in helper["path"].split("/"))
            or not isinstance(helper["sha256"], str)
            or not re.fullmatch(r"[0-9a-f]{64}", helper["sha256"])
        ):
            raise ValueError("production_profile_input_invalid")
    store_helpers = [helper for helper in helpers.values() if "hashAlgorithm" in helper]
    if store_helpers:
        first = store_helpers[0]
        if len(store_helpers) != 3 or any(
            helper["path"] != "Contents/MacOS/ScribeStorePipeBridge"
            or helper["sha256"] != first["sha256"]
            for helper in store_helpers
        ):
            raise ValueError("production_profile_input_invalid")
    elif any(
        helper["path"] == "Contents/MacOS/ScribeStorePipeBridge" for helper in helpers.values()
    ):
        # The Store bridge is re-signed by Apple; its old raw-file declaration
        # must not silently select another admission algorithm.
        raise ValueError("production_profile_input_invalid")
    auth = {
        "enabled": enable_clients,
        "identityProfile": (
            "core-production-personal-v1"
            if config.profile == "core-production-personal-v1"
            else "clerk-organization-v1"
        ),
        "publishableKey": key,
        "frontendOrigin": config.production.issuer,
        "organizationId": config.production.organization_id,
        "audience": config.production.audience,
        "sessionClaimsReceiptSha256": config.production.session_claims_receipt_sha256,
        "nativePolicyReceiptSha256": config.production.native_policy_receipt_sha256,
    }
    auth = {name: item for name, item in auth.items() if item is not None}
    wire = {
        "profile": (
            "core-production-personal-https-v1"
            if config.profile == "core-production-personal-v1"
            else "core-production-organization-https-v1"
        ),
        "endpoint": config.production.receiver_origin,
    }
    application = {
        "profile": config.profile,
        "enabled": enable_clients,
        "coreOrigin": config.production.core_origin,
        "uploadOrigins": [upload],
    }
    return {
        "receiver": config.model_copy(update={"enabled": False}).model_dump(
            mode="json", by_alias=True
        ),
        "ios": {
            "CFBundleIdentifier": "com.cosmaneura.scribe.beta",
            "ITSAppUsesNonExemptEncryption": False,
            "CosmasNativeAuth": auth,
            "ScribeProviderReceiver": wire,
            "ScribeProviderApplication": application,
        },
        "desktop_auth": {"CosmasNativeAuth": auth, "ScribeProviderReceiver": wire},
        "desktop": {
            "schema": 2,
            "profile": config.profile,
            "enabled": enable_clients,
            "coreOrigin": config.production.core_origin,
            "workspaceId": workspace,
            "deploymentReceiptSha256": config.production.deployment_receipt_sha256,
            "uploadOrigins": [upload],
            **helpers,
        },
    }


def prepare(
    source: Path,
    output: Path,
    *,
    ios_build_number: object = None,
    enable_clients: bool = False,
    i_am_john_unlocking_production: bool = False,
) -> None:
    require_founder_unlock(i_am_john_unlocking_production)
    # Validate before any output directory or file is created.
    build_number = require_ios_build_number(ios_build_number)

    def unique(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError("production_profile_input_invalid")
            result[key] = value
        return result

    if source.is_symlink() or not source.is_file() or source.stat().st_size > 16384:
        raise ValueError("production_profile_input_invalid")
    profiles = project(
        json.loads(source.read_bytes(), object_pairs_hook=unique), enable_clients=enable_clients
    )
    marker = environment_marker(PRODUCTION_CORE)
    profiles["ios"]["CFBundleDisplayName"] = "Scribe " + marker
    # Explicit founder input only — never default or invent a CFBundleVersion.
    profiles["ios"]["CFBundleVersion"] = build_number
    # Receipt is built only from packaging constants and the enable flag —
    # never from CosmasNativeAuth, client.publishable_key, or any secret var.
    receipt = nonsecret_build_receipt(
        build_number=build_number,
        auth_enabled=enable_clients,
        frontend_origin=PRODUCTION_CLERK_ORIGIN,
        core_origin=PRODUCTION_CORE,
        scribe_production_organization_expected=True,
    )
    output.mkdir(mode=0o700)
    for name in ("receiver", "desktop"):
        (output / (name + "-profile.json")).write_text(json.dumps(profiles[name], indent=2) + "\n")
    for name in ("ios", "desktop_auth"):
        (output / (name + "-info-fragment.plist")).write_bytes(plistlib.dumps(profiles[name]))
    (output / "compile-definition.txt").write_text("SCRIBE_PRODUCTION_ORGANIZATION\n")
    (output / "status.json").write_text(
        json.dumps(
            {
                "enabled": False,
                "clients_enabled": enable_clients,
                "signed": False,
                "installed": False,
                "deployed": False,
                "production_qualified": False,
            }
        )
        + "\n"
    )
    (output / "build-receipt.json").write_text(json.dumps(receipt, indent=2) + "\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument(
        "--ios-build-number",
        required=True,
        help="CFBundleVersion for production iOS (positive integer, optionally dotted)",
    )
    parser.add_argument("--i-am-john-unlocking-production", action="store_true")
    parser.add_argument(
        "--enable-clients",
        action="store_true",
        help=(
            "Enable only the explicitly bound native client profiles; "
            "receiver and cloud remain unchanged"
        ),
    )
    args = parser.parse_args()
    prepare(
        args.source,
        args.output,
        ios_build_number=args.ios_build_number,
        enable_clients=args.enable_clients,
        i_am_john_unlocking_production=args.i_am_john_unlocking_production,
    )
