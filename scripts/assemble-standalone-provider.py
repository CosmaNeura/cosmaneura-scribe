"""Assemble an unsigned provider payload from explicit local build outputs.

Does not install, sign, register URL schemes, launch helpers, enable an account,
select an upload service, or contact a service. Output must be a new directory.
"""

from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import plistlib
import re
import shutil
import sys
from pathlib import Path
from urllib.parse import urlparse

sys.path.insert(0, str(Path(__file__).resolve().parent / "standalone-provider"))
from packaging_guard import (  # noqa: E402
    STAGING_CORE,
    environment_marker,
    preflight_compile_environment,
    preflight_tree,
    refuse_live_payload,
    require_founder_unlock,
)

# CFBundleVersion: positive integer, optionally dotted (99 / 99.1 / 99.1.2).
IOS_BUILD_NUMBER_PATTERN = re.compile(r"[1-9]\d*(?:\.(?:0|[1-9]\d*)){0,2}")


def clerk_frontend_host(origin: str) -> str:
    host = urlparse(origin).hostname
    if not isinstance(host, str) or not host:
        raise ValueError("provider_build_receipt_unavailable")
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


def stamp_renderer_diagnostics(
    www: Path, *, build_number: str, marker: str, display_name: str
) -> None:
    """Stamp non-secret build/S/P meta tags into packaged provider HTML."""
    for path in sorted(www.rglob("*.html")):
        if path.is_symlink() or not path.is_file():
            continue
        text = path.read_text(encoding="utf-8")
        if "scribe-build-number" in text:
            continue
        meta = (
            f'<meta name="scribe-build-number" content="{build_number}">'
            f'<meta name="scribe-environment-marker" content="{marker}">'
            f'<meta name="scribe-bundle-display-name" content="{display_name}">'
        )
        if "<head>" in text:
            path.write_text(text.replace("<head>", "<head>" + meta, 1), encoding="utf-8")
        elif "<head " in text.lower():
            # Keep packaging deterministic when the head tag already has attributes.
            lowered = text.lower()
            start = lowered.index("<head")
            end = text.index(">", start) + 1
            path.write_text(text[:end] + meta + text[end:], encoding="utf-8")


def digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def production_profiles(args: argparse.Namespace, helpers: dict) -> dict | None:
    source = getattr(args, "production_inputs", None)
    enabled = getattr(args, "enable_production_clients", False)
    if source is None:
        if enabled or getattr(args, "production_native_build_receipt", None) is not None:
            raise ValueError("production_profile_unavailable")
        return None
    if getattr(args, "ios_profile", None) is not None:
        raise ValueError("production_profile_unavailable")

    def unique(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError("production_profile_unavailable")
            result[key] = value
        return result

    receipt = getattr(args, "production_native_build_receipt", None)
    if (
        source.is_symlink()
        or not source.is_file()
        or source.stat().st_size > 16384
        or receipt is None
        or receipt.is_symlink()
        or not receipt.is_file()
        or receipt.stat().st_size > 1048576
    ):
        raise ValueError("production_profile_unavailable")
    build = json.loads(receipt.read_bytes(), object_pairs_hook=unique)
    command = build.get("command")
    if (
        build.get("production_organization_compiled") is not True
        or not isinstance(command, list)
        or not all(isinstance(item, str) for item in command)
        or "-DSCRIBE_PRODUCTION_ORGANIZATION" not in command
        or any("SCRIBE_VIRTUAL_LAB_NETWORK" in item for item in command)
    ):
        raise ValueError("production_profile_unavailable")
    repo = Path(__file__).resolve().parents[1]
    pins = build.get("source_sha256", {})
    required = {
        "scripts/standalone-provider/DesktopProviderMain.swift": [
            "scripts/standalone-provider/DesktopProviderMain.swift"
        ],
        "scripts/standalone-provider/ProviderNativeTransport.swift": [
            "scripts/standalone-provider/ProviderNativeTransport.swift"
        ],
    }
    for name in ("NativeClerkConfiguration.swift", "NativeTokenPolicy.swift"):
        path = "apps/capture/native-plugins/cosmas-native-auth/Sources/CosmasNativeAuth/" + name
        required[path] = [path, "native-auth/Sources/CosmasNativeAuth/" + name]
    for path, aliases in required.items():
        found = [name for name in aliases if name in pins]
        if len(found) != 1 or pins[found[0]] != digest(repo / path):
            raise ValueError("production_profile_unavailable")
    value = json.loads(source.read_bytes(), object_pairs_hook=unique)
    # Store MAS XPC declarations are for prepare_production_profiles only.
    # This assembler is the Direct Beta native-helper route and keeps raw-sha equality.
    if isinstance(value, dict):
        declared = value.get("desktop_helpers")
        if isinstance(declared, dict) and any(
            isinstance(entry, dict) and entry.get("hashAlgorithm") == "macho-store-v1"
            for entry in declared.values()
        ):
            raise ValueError("store_declaration_not_accepted_by_assembler")
    if not isinstance(value, dict) or value.get("desktop_helpers") != helpers:
        raise ValueError("production_profile_unavailable")
    directory = Path(__file__).resolve().parent / "standalone-provider"
    sys.path.insert(0, str(directory))
    try:
        spec = importlib.util.spec_from_file_location(
            "production_profile_projection", directory / "prepare_production_profiles.py"
        )
        assert spec is not None and spec.loader is not None
        projector = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(projector)
        runtime = sys.modules["receiver_runtime"]
        if Path(runtime.__file__).resolve() != directory / "receiver_runtime.py":
            raise ValueError("production_profile_unavailable")
        return projector.project(value, enable_clients=enabled)
    finally:
        sys.path.remove(str(directory))


def assemble(args: argparse.Namespace, *, production_entry: bool = False) -> None:
    production = any(
        getattr(args, name, None)
        for name in (
            "production_inputs",
            "enable_production_clients",
            "production_native_build_receipt",
        )
    )
    if production_entry:
        require_founder_unlock(getattr(args, "i_am_john_unlocking_production", False))
        if not getattr(args, "production_inputs", None):
            raise ValueError("Founder production assembly requires --production-inputs")
    elif production:
        raise ValueError(
            "Production packaging locked: use the founder-only assemble-production-provider.py"
        )
    elif getattr(args, "ios_profile", None) is None:
        raise ValueError("Expected the approved, disabled P1 iOS staging profile")
    preflight_compile_environment(production=production_entry)
    helpers: dict[str, dict[str, str]] = {}
    for kind, executable in (
        ("auth", "ScribeDesktopProvider"),
        ("audio", "ScribeDesktopAudioHelper"),
        ("presentation", "ScribeProviderPresentationHelper"),
    ):
        source = (args.auth_build if kind == "auth" else args.audio_build) / executable
        if not source.is_file() or source.is_symlink():
            raise ValueError("Native build output is unavailable")
        helpers[kind] = {
            "path": "native/" + executable + ".app/Contents/MacOS/" + executable,
            "sha256": digest(source),
        }
    projected = production_profiles(args, helpers)
    if not projected:
        preflight_tree(args.ios_profile, "iOS profile")
    profile = projected["ios"] if projected else plistlib.loads(args.ios_profile.read_bytes())
    refuse_live_payload(profile, "iOS profile", production=production_entry)
    application = profile.get("ScribeProviderApplication", {})
    if not projected and (
        profile["CFBundleIdentifier"] != "com.cosmaneura.scribe.beta"
        or profile["CosmasNativeAuth"]["enabled"] is not False
        or profile["CosmasNativeAuth"]["frontendOrigin"]
        != "https://resolved-emu-53.clerk.accounts.dev"
        or profile["ScribeProviderReceiver"]["profile"] != "core-staging-https-v1"
        or not isinstance(application, dict)
        or application.get("coreOrigin", STAGING_CORE) != STAGING_CORE
        or application.get("enabled", False) is not False
    ):
        raise ValueError("Expected the approved, disabled P1 iOS staging profile")
    package_profile: dict[str, object] = (
        projected["desktop"]
        if projected
        else {
            "schema": 1,
            "enabled": False,
            "coreOrigin": STAGING_CORE,
            "uploadOrigins": [],
            **helpers,
        }
    )
    marker = environment_marker(package_profile["coreOrigin"])
    if projected:
        # Production iOS path: explicit founder input only — never default to "1".
        build_number = require_ios_build_number(getattr(args, "ios_build_number", None))
    else:
        build_number = str(profile.get("CFBundleVersion") or "1")
        if not IOS_BUILD_NUMBER_PATTERN.fullmatch(build_number):
            build_number = "1"
    profile["CFBundleVersion"] = build_number
    profile["CFBundleDisplayName"] = "Scribe " + marker
    profile["UIBackgroundModes"] = sorted(set(profile.get("UIBackgroundModes", []) + ["audio"]))
    # Receipt uses the sealed profile's configured frontendOrigin and Core
    # origin — never publishableKey / secret fields — and is file-only.
    auth_settings = profile.get("CosmasNativeAuth", {})
    if not isinstance(auth_settings, dict):
        raise ValueError("Expected CosmasNativeAuth in the sealed iOS profile")
    frontend_origin = auth_settings.get("frontendOrigin")
    if not isinstance(frontend_origin, str):
        raise ValueError("Expected CosmasNativeAuth.frontendOrigin in the sealed iOS profile")
    build_receipt = nonsecret_build_receipt(
        build_number=build_number,
        auth_enabled=bool(projected["desktop"]["enabled"]) if projected else False,
        frontend_origin=frontend_origin,
        core_origin=str(package_profile["coreOrigin"]),
        scribe_production_organization_expected=bool(projected),
    )
    if not projected:
        # Native staging settings deliberately have no independently selectable origin.
        profile["ScribeProviderApplication"] = {"enabled": False, "uploadOrigins": []}
    refuse_live_payload(package_profile, "desktop profile", production=production_entry)
    refuse_live_payload(profile, "sealed iOS profile", production=production_entry)
    for source, label in (
        (args.desktop_host, "desktop payload"),
        (args.ios_renderer, "iOS renderer payload"),
        (args.auth_build / "ScribeDesktopProvider_ClerkKit.bundle", "Clerk resources"),
        (args.auth_build / "build-inputs.json", "native auth build receipt"),
        (args.audio_build / "build-inputs.json", "native audio build receipt"),
    ):
        preflight_tree(source, label, production=production_entry)
    output = args.output.resolve()
    output.mkdir(mode=0o700)  # exclusive: preserve any existing application/payload
    desktop = output / "desktop"
    shutil.copytree(args.desktop_host, desktop)
    for kind, executable in (
        ("auth", "ScribeDesktopProvider"),
        ("audio", "ScribeDesktopAudioHelper"),
        ("presentation", "ScribeProviderPresentationHelper"),
    ):
        source = (args.auth_build if kind == "auth" else args.audio_build) / executable
        if not source.is_file() or source.is_symlink():
            raise ValueError("Native build output is unavailable")
        bundle_id = "com.cosmaneura.scribe.beta.desktop." + kind
        bundle = desktop / "native" / (executable + ".app")
        macos = bundle / "Contents/MacOS"
        resources = bundle / "Contents/Resources"
        macos.mkdir(parents=True)
        resources.mkdir()
        target = macos / executable
        shutil.copy2(source, target)
        target.chmod(0o755)
        info: dict[str, object] = {
            "CFBundleIdentifier": bundle_id,
            "CFBundleExecutable": executable,
            "CFBundleName": executable,
            "CFBundleDisplayName": "Cosmaneura Scribe Beta " + marker,
            "CFBundlePackageType": "APPL",
            "CFBundleShortVersionString": "0.1.0",
            "CFBundleVersion": "1",
            "LSMinimumSystemVersion": "14.2",
            "LSUIElement": True,
        }
        if kind == "auth":
            info.update(
                {
                    "CosmasNativeAuth": profile["CosmasNativeAuth"],
                    "ScribeProviderReceiver": profile["ScribeProviderReceiver"],
                    "CFBundleURLTypes": [{"CFBundleURLSchemes": [bundle_id]}],
                }
            )
            shutil.copytree(
                args.auth_build / "ScribeDesktopProvider_ClerkKit.bundle",
                resources / "ScribeDesktopProvider_ClerkKit.bundle",
            )
        elif kind == "audio":
            info.update(
                {
                    "NSMicrophoneUsageDescription": (
                        "Scribe records your microphone for the visit you choose."
                    ),
                    "NSAudioCaptureUsageDescription": (
                        "Scribe records the meeting window you choose for this visit."
                    ),
                }
            )
        (bundle / "Contents/Info.plist").write_bytes(plistlib.dumps(info, sort_keys=True))
        helpers[kind] = {"path": target.relative_to(desktop).as_posix(), "sha256": digest(target)}
    if projected and any(projected["desktop"][kind] != value for kind, value in helpers.items()):
        raise ValueError("production_profile_unavailable")
    (desktop / "provider-profile.json").write_text(json.dumps(package_profile, indent=2) + "\n")
    ios = output / "ios"
    shutil.copytree(args.ios_renderer, ios / "www")
    stamp_renderer_diagnostics(
        ios / "www",
        build_number=build_number,
        marker=marker,
        display_name=str(profile["CFBundleDisplayName"]),
    )
    (ios / "StandaloneBuildProfile.plist").write_bytes(plistlib.dumps(profile, sort_keys=True))
    (output / "build-receipt.json").write_text(json.dumps(build_receipt, indent=2) + "\n")
    files = {
        p.relative_to(output).as_posix(): digest(p)
        for p in sorted(output.rglob("*"))
        if p.is_file()
    }
    receipt: dict[str, object] = {
        "schema": 1,
        "files_sha256": files,
        "desktop_factory_included": True,
        "native_helpers": list(helpers),
        "ios_provider_entry_included": True,
        "enabled": bool(projected and projected["desktop"]["enabled"]),
        "profile": projected["desktop"]["profile"] if projected else "core-staging-personal-v1",
        "production_qualified": False,
        "production_native_build_receipt_sha256": digest(args.production_native_build_receipt)
        if projected
        else None,
        "production_profile_inputs_sha256": digest(args.production_inputs) if projected else None,
        "ios_production_compile_required": bool(projected),
        "signed": False,
        "installed": False,
        "launched": False,
        "pending": [
            *([] if projected else ["exact Scribe ciphertext upload origin"]),
            "reviewed release configuration and activation",
            "production installed-client qualification"
            if projected
            else "staging provider qualification",
            "distribution signing and installed packaging",
            "installed workflow acceptance",
        ],
    }
    (output / "assembly.json").write_text(json.dumps(receipt, indent=2) + "\n")
    print(json.dumps({"output": str(output), "files": len(files), "enabled": receipt["enabled"]}))


def main(*, production_entry: bool = False) -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    for option in (
        "output",
        "desktop-host",
        "auth-build",
        "audio-build",
        "ios-renderer",
    ):
        parser.add_argument("--" + option, type=Path, required=True)
    if production_entry:
        parser.add_argument("--production-inputs", type=Path, required=True)
        parser.add_argument(
            "--ios-build-number",
            required=True,
            help="CFBundleVersion for production iOS (positive integer, optionally dotted)",
        )
        parser.add_argument("--i-am-john-unlocking-production", action="store_true")
    else:
        profile = parser.add_mutually_exclusive_group(required=True)
        profile.add_argument("--ios-profile", type=Path)
        profile.add_argument("--production-inputs", type=Path)
    parser.add_argument("--production-native-build-receipt", type=Path)
    parser.add_argument("--enable-production-clients", action="store_true")
    try:
        assemble(parser.parse_args(), production_entry=production_entry)
    except ValueError as error:
        parser.exit(2, f"{error}\n")


if __name__ == "__main__":
    main()
