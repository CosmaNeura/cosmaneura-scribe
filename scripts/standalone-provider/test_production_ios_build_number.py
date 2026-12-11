"""Synthetic fixtures only: explicit production iOS CFBundleVersion input."""

from __future__ import annotations

import json
import plistlib

import pytest
from prepare_production_profiles import prepare
from test_production_composition import profile_input


@pytest.mark.parametrize(
    "invalid",
    [
        None,
        "",
        " ",
        "0",
        "-1",
        "99a",
        "99.",
        ".99",
        "99.1.2.3",
        "01",
        "1.02",
        "1.2.3.4",
        "not-a-number",
        99,
        99.1,
    ],
)
def test_prepare_rejects_missing_or_invalid_ios_build_number_without_output(
    tmp_path, monkeypatch, invalid
):
    monkeypatch.setenv("SCRIBE_FOUNDER_PRODUCTION_UNLOCK", "1")
    source = tmp_path / "owner.json"
    source.write_bytes(json.dumps(profile_input()).encode())
    output = tmp_path / "profiles"
    with pytest.raises(ValueError, match="ios_build_number required"):
        prepare(
            source,
            output,
            ios_build_number=invalid,
            i_am_john_unlocking_production=True,
        )
    assert not output.exists()
    assert list(tmp_path.iterdir()) == [source]


def test_prepare_writes_explicit_build_number_and_export_compliance_key(
    tmp_path, monkeypatch
):
    monkeypatch.setenv("SCRIBE_FOUNDER_PRODUCTION_UNLOCK", "1")
    source = tmp_path / "owner.json"
    source.write_bytes(json.dumps(profile_input()).encode())
    output = tmp_path / "profiles"
    prepare(
        source,
        output,
        ios_build_number="99",
        i_am_john_unlocking_production=True,
    )
    ios = plistlib.loads((output / "ios-info-fragment.plist").read_bytes())
    receipt = json.loads((output / "build-receipt.json").read_text())
    assert ios["CFBundleVersion"] == "99"
    assert receipt["build_number"] == "99"
    assert ios["ITSAppUsesNonExemptEncryption"] is False
    assert type(ios["ITSAppUsesNonExemptEncryption"]) is bool
