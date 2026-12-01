#!/usr/bin/env python3
"""Download, cache and hash-lock the build-time lemma data sources.

The cached files are intentionally not shipped in the XPI.  A normal update uses
versions and hashes from lemma_sources.lock.json; --refresh downloads the current
upstream files and rewrites the lock after every file has been verified.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CACHE = ROOT / "scripts" / ".lemma_sources"
LOCK = ROOT / "scripts" / "lemma_sources.lock.json"

SOURCES = {
    "specialist": {
        "release": "2026",
        "url": "https://data.lhncbc.nlm.nih.gov/public/lsg/lexicon/2026/release/LEX_DOC/MISC/inflVars.data",
        "path": CACHE / "specialist-2026" / "inflVars.data",
        "license": "SPECIALIST NLP Tools Terms and Conditions",
    },
    "ecdict": {
        "release": "master (hash-locked)",
        "url": "https://raw.githubusercontent.com/skywind3000/ECDICT/master/stardict.csv",
        "path": CACHE / "ecdict" / "stardict.csv",
        "license": "MIT",
    },
    "wordnet": {
        "release": "3.0",
        "url": "https://wordnetcode.princeton.edu/3.0/WordNet-3.0.tar.gz",
        "path": CACHE / "wordnet-3.0" / "WordNet-3.0.tar.gz",
        "license": "WordNet 3.0 license",
    },
}


def file_hash(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def atomic_json(path: Path, value: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(
        json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    os.replace(temporary, path)


def download(url: str, destination: Path) -> None:
    destination.parent.mkdir(parents=True, exist_ok=True)
    temporary = destination.with_suffix(destination.suffix + ".part")
    request = urllib.request.Request(
        url, headers={"User-Agent": "HoverTranslateEudic-lemma-builder/1.0"}
    )
    try:
        with urllib.request.urlopen(request, timeout=180) as response, temporary.open(
            "wb"
        ) as output:
            shutil.copyfileobj(response, output, length=1024 * 1024)
        os.replace(temporary, destination)
    finally:
        if temporary.exists():
            temporary.unlink()


def load_lock() -> dict:
    if not LOCK.exists():
        return {"schema": 1, "sources": {}}
    return json.loads(LOCK.read_text(encoding="utf-8"))


def prepare_source(name: str, refresh: bool, locked: dict) -> dict:
    source = SOURCES[name]
    path: Path = source["path"]
    expected_hash = locked.get("sha256")

    if not refresh and path.exists():
        actual_hash = file_hash(path)
        if expected_hash and actual_hash != expected_hash:
            raise RuntimeError(
                f"{name}: cached file hash differs from the lock; use --refresh "
                "to accept a new upstream version"
            )
        print(f"{name}: cached, sha256={actual_hash}")
        return {
            **{k: v for k, v in source.items() if k != "path"},
            "path": str(path.relative_to(ROOT)).replace("\\", "/"),
            "bytes": path.stat().st_size,
            "sha256": actual_hash,
        }

    # Reuse the cache produced by the previous ECDICT cross-check script.
    legacy_ecdict = ROOT / "scripts" / ".lemma_probe_out" / "cache" / "ecdict.csv"
    if name == "ecdict" and not refresh and not path.exists() and legacy_ecdict.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = path.with_suffix(".csv.tmp")
        shutil.copy2(legacy_ecdict, temporary)
        os.replace(temporary, path)
        actual_hash = file_hash(path)
        print(f"ecdict: imported existing cache, sha256={actual_hash}")
    else:
        print(f"{name}: downloading {source['url']}")
        download(source["url"], path)
        actual_hash = file_hash(path)

    if expected_hash and not refresh and actual_hash != expected_hash:
        raise RuntimeError(f"{name}: downloaded file does not match its locked SHA-256")

    return {
        **{k: v for k, v in source.items() if k != "path"},
        "path": str(path.relative_to(ROOT)).replace("\\", "/"),
        "bytes": path.stat().st_size,
        "sha256": actual_hash,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--refresh", action="store_true", help="download upstream files and update hashes"
    )
    parser.add_argument(
        "--specialist-year", type=int,
        help="select a SPECIALIST annual release, normally together with --refresh",
    )
    args = parser.parse_args()

    if args.specialist_year:
        if args.specialist_year < 2026:
            parser.error("--specialist-year must be 2026 or later")
        year = str(args.specialist_year)
        SOURCES["specialist"] = {
            "release": year,
            "url": (
                "https://data.lhncbc.nlm.nih.gov/public/lsg/lexicon/"
                f"{year}/release/LEX_DOC/MISC/inflVars.data"
            ),
            "path": CACHE / f"specialist-{year}" / "inflVars.data",
            "license": "SPECIALIST NLP Tools Terms and Conditions",
        }

    lock = load_lock()
    old_sources = lock.get("sources", {})
    new_sources = {}
    # Do not rewrite the lock until all three sources are available and hashed.
    for name in SOURCES:
        new_sources[name] = prepare_source(name, args.refresh, old_sources.get(name, {}))

    atomic_json(
        LOCK,
        {
            "schema": 1,
            "generated_at": datetime.now(timezone.utc).isoformat(),
            "sources": new_sources,
        },
    )
    print(f"Source lock written: {LOCK}")


if __name__ == "__main__":
    main()
