"""Validate dispatch inputs before running tests and building a release bundle."""

import json
import os
from pathlib import Path
import re


target = os.environ["TARGET"]
expected_version = os.environ["RELEASE_VERSION"]
rollout = os.environ["ROLLOUT"]

if target not in {"build-only", "validate", "internal", "production"}:
    raise SystemExit("Choose build-only, validate, internal, or production.")
if not re.fullmatch(r"\d{1,3}", rollout):
    raise SystemExit("Rollout must be an integer percentage.")
percentage = int(rollout)
if target == "production" and not 1 <= percentage <= 100:
    raise SystemExit("Choose an explicit production rollout from 1 to 100 percent.")
if target != "production" and percentage != 0:
    raise SystemExit("Use rollout 0 outside production.")

if target != "build-only":
    for locale, key in (("en-US", "NOTES_EN"), ("ru-RU", "NOTES_RU")):
        notes = os.environ[key].strip()
        if not 1 <= len(notes.encode("utf-16-le")) // 2 <= 500:
            raise SystemExit(f"Provide release notes of 1–500 characters for {locale}.")

config = json.loads(Path("app.json").read_text())["expo"]
package = json.loads(Path("package.json").read_text())
gradle = Path("android/app/build.gradle").read_text()
name = re.search(r'^\s*versionName\s*=\s*"([0-9.]+)"', gradle, re.M)
code = re.search(r"^\s*versionCode\s*=\s*(\d+)", gradle, re.M)
if (
    not re.fullmatch(r"\d+\.\d+\.\d+", expected_version)
    or not name
    or not code
    or not expected_version == name[1] == config["version"] == package["version"]
    or int(code[1]) != config["android"]["versionCode"]
):
    raise SystemExit("The requested version and Android version fields must match.")

status = "inProgress" if target == "production" and percentage < 100 else "completed"
with Path(os.environ["GITHUB_OUTPUT"]).open("a") as output:
    print(f"version_code={code[1]}", file=output)
    print(f"release_status={status}", file=output)
    print(f"rollout_fraction={percentage / 100}", file=output)

with Path(os.environ["GITHUB_STEP_SUMMARY"]).open("a") as summary:
    print(f"## Vaulto {expected_version} (versionCode {code[1]})", file=summary)
    print(f"Commit: {os.environ['GITHUB_SHA']}", file=summary)
    print(f"Target: {target}", file=summary)
    if target == "production":
        print(f"Production rollout: {percentage}%", file=summary)
