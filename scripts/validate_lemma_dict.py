#!/usr/bin/env python3
"""Validate staged lemma tables and cross-check them against ECDICT/WordNet.

Structural defects and runtime regressions are release blockers.  Disagreement
with an auxiliary source is reported, not silently repaired: neither ECDICT nor
WordNet Morphy is treated as a universal gold standard for this no-context API.
"""

from __future__ import annotations

import argparse
import csv
import json
import re
import sys
import tarfile
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ALPHA = re.compile(r"^[a-z]+$")
MORPHY_RULES = {
    "noun": [("s", ""), ("ses", "s"), ("xes", "x"), ("zes", "z"),
             ("ches", "ch"), ("shes", "sh"), ("men", "man"), ("ies", "y")],
    "verb": [("s", ""), ("ies", "y"), ("es", "e"), ("es", ""),
             ("ed", "e"), ("ed", ""), ("ing", "e"), ("ing", "")],
    "adj": [("er", ""), ("est", ""), ("er", "e"), ("est", "e")],
    "adv": [],
}


def write_csv(path: Path, fields: list[str], rows: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8-sig", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=fields)
        writer.writeheader()
        writer.writerows(rows)


def write_json(path: Path, value: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def load_ecdict(path: Path):
    csv.field_size_limit(1 << 30)
    heads: set[str] = set()
    frequency: dict[str, int] = {}
    reverse: dict[str, set[str]] = defaultdict(set)
    with path.open(encoding="utf-8", newline="") as handle:
        for row in csv.DictReader(handle):
            word = (row.get("word") or "").strip().lower()
            if not ALPHA.fullmatch(word):
                continue
            heads.add(word)
            try:
                frq = max(int(row.get("frq") or 0), 0)
                bnc = max(int(row.get("bnc") or 0), 0)
            except ValueError:
                frq = bnc = 0
            frequency[word] = frq + bnc * 10
            for part in (row.get("exchange") or "").split("/"):
                if ":" not in part:
                    continue
                kind, value = part.split(":", 1)
                value = value.strip().lower()
                if kind in "pdi3rts" and ALPHA.fullmatch(value) and value != word:
                    reverse[value].add(word)
    return heads, frequency, reverse


def load_wordnet(path: Path):
    """Read WordNet 3.0 directly from the official tar.gz; no NLTK required."""
    heads: dict[str, set[str]] = {pos: set() for pos in MORPHY_RULES}
    exceptions: dict[str, dict[str, set[str]]] = {
        pos: defaultdict(set) for pos in MORPHY_RULES
    }
    with tarfile.open(path, "r:gz") as archive:
        members = {member.name: member for member in archive.getmembers() if member.isfile()}
        for pos in MORPHY_RULES:
            index_member = next(
                (m for name, m in members.items() if name.endswith(f"/dict/index.{pos}")), None
            )
            exc_member = next(
                (m for name, m in members.items() if name.endswith(f"/dict/{pos}.exc")), None
            )
            if not index_member or not exc_member:
                raise RuntimeError(f"WordNet archive is missing index.{pos} or {pos}.exc")
            index_file = archive.extractfile(index_member)
            exc_file = archive.extractfile(exc_member)
            assert index_file and exc_file
            for raw in index_file:
                line = raw.decode("utf-8").strip()
                if not line or line.startswith(" "):
                    continue
                word = line.split()[0].lower()
                if ALPHA.fullmatch(word):
                    heads[pos].add(word)
            for raw in exc_file:
                pieces = raw.decode("utf-8").strip().split()
                if len(pieces) < 2 or not ALPHA.fullmatch(pieces[0]):
                    continue
                bases = {base.lower() for base in pieces[1:] if ALPHA.fullmatch(base)}
                bases = {base for base in bases if base in heads[pos]}
                if bases:
                    exceptions[pos][pieces[0].lower()].update(bases)

    def candidates(form: str) -> set[str]:
        result: set[str] = set()
        for pos, rules in MORPHY_RULES.items():
            result.update(exceptions[pos].get(form, set()))
            for suffix, replacement in rules:
                if not form.endswith(suffix):
                    continue
                base = form[: len(form) - len(suffix)] + replacement
                if base in heads[pos]:
                    result.add(base)
        return result

    return heads, candidates


def find_cycles(lemma_map: dict[str, str]) -> list[list[str]]:
    cycles = []
    seen: set[str] = set()
    for start in lemma_map:
        if start in seen:
            continue
        path = []
        positions = {}
        current = start
        while current in lemma_map and current not in positions and current not in seen:
            positions[current] = len(path)
            path.append(current)
            current = lemma_map[current]
        if current in positions:
            cycles.append(path[positions[current]:] + [current])
        seen.update(path)
    return cycles


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", type=Path, required=True)
    parser.add_argument("--report-dir", type=Path, required=True)
    args = parser.parse_args()
    data_dir = args.data_dir.resolve()
    report_dir = args.report_dir.resolve()
    report_dir.mkdir(parents=True, exist_ok=True)

    lemma_map = json.loads((data_dir / "lemma_dict.json").read_text(encoding="utf-8"))
    known_raw = json.loads((data_dir / "lemma_known.json").read_text(encoding="utf-8"))
    known = set(known_raw.split())
    lock = json.loads((ROOT / "scripts" / "lemma_sources.lock.json").read_text(encoding="utf-8"))
    sources = lock["sources"]

    errors: list[dict] = []
    for form, lemma in lemma_map.items():
        if not ALPHA.fullmatch(form) or not ALPHA.fullmatch(lemma):
            errors.append({"type": "non_alpha", "form": form, "lemma": lemma})
        if form == lemma:
            errors.append({"type": "self_mapping", "form": form, "lemma": lemma})
        if not form or not lemma:
            errors.append({"type": "blank", "form": form, "lemma": lemma})
    cycles = find_cycles(lemma_map)
    for cycle in cycles:
        errors.append({"type": "cycle", "form": "→".join(cycle), "lemma": ""})
    overlap = sorted(set(lemma_map) & known)
    chained_targets = sorted(set(lemma_map.values()) & set(lemma_map))

    ecdict_heads, ecdict_frequency, ecdict_reverse = load_ecdict(
        ROOT / sources["ecdict"]["path"]
    )
    ecdict_disagreements = []
    missing_targets = []
    additions = []
    for form, lemma in lemma_map.items():
        alternatives = ecdict_reverse.get(form, set())
        if alternatives and lemma not in alternatives:
            ecdict_disagreements.append({
                "form": form, "lemma": lemma,
                "ecdict": "/".join(sorted(alternatives)),
                "form_is_ecdict_headword": form in ecdict_heads,
                "frequency": ecdict_frequency.get(form, 0),
            })
        if lemma not in ecdict_heads:
            missing_targets.append({"form": form, "lemma": lemma})
    for form, alternatives in ecdict_reverse.items():
        if form in lemma_map or form in known or len(alternatives) != 1:
            continue
        lemma = next(iter(alternatives))
        if lemma in known:
            additions.append({
                "form": form, "lemma": lemma, "frequency": ecdict_frequency.get(form, 0)
            })
    ecdict_disagreements.sort(key=lambda row: (-row["frequency"], row["form"]))
    additions.sort(key=lambda row: (-row["frequency"], row["form"]))

    wordnet_heads, morphy_candidates = load_wordnet(ROOT / sources["wordnet"]["path"])
    wordnet_disagreements = []
    wordnet_covered = 0
    for form, lemma in lemma_map.items():
        candidates = morphy_candidates(form)
        if not candidates:
            continue
        wordnet_covered += 1
        if lemma not in candidates:
            wordnet_disagreements.append({
                "form": form, "lemma": lemma, "wordnet": "/".join(sorted(candidates))
            })

    write_csv(report_dir / "validation-errors.csv", ["type", "form", "lemma"], errors)
    write_csv(
        report_dir / "ecdict-disagreements.csv",
        ["form", "lemma", "ecdict", "form_is_ecdict_headword", "frequency"],
        ecdict_disagreements,
    )
    write_csv(report_dir / "targets-not-in-ecdict.csv", ["form", "lemma"], missing_targets)
    write_csv(
        report_dir / "ecdict-candidate-additions.csv", ["form", "lemma", "frequency"], additions
    )
    write_csv(
        report_dir / "wordnet-disagreements.csv", ["form", "lemma", "wordnet"],
        wordnet_disagreements,
    )

    summary = {
        "schema": 1,
        "data_dir": str(data_dir),
        "mapping_entries": len(lemma_map),
        "known_entries": len(known),
        "structural_errors": len(errors),
        "cycles": len(cycles),
        "known_mapping_overlap": len(overlap),
        "chained_targets": len(chained_targets),
        "ecdict": {
            "headwords": len(ecdict_heads),
            "disagreements": len(ecdict_disagreements),
            "targets_not_in_ecdict": len(missing_targets),
            "candidate_additions_not_auto_merged": len(additions),
        },
        "wordnet": {
            "headwords": {pos: len(words) for pos, words in wordnet_heads.items()},
            "covered_mappings": wordnet_covered,
            "disagreements": len(wordnet_disagreements),
        },
        "release_blocker": bool(errors),
        "sources": {
            name: {"release": item["release"], "sha256": item["sha256"]}
            for name, item in sources.items()
        },
    }
    write_json(report_dir / "validation-summary.json", summary)

    lines = [
        "# 词形还原词库验证报告", "",
        "## 结论", "",
        ("**未通过：存在结构性错误，禁止发布。**" if errors else "**结构验证通过；交叉来源差异已单列，未被静默合并。**"),
        "",
        f"- 映射条目：{len(lemma_map):,}",
        f"- 已知词头/独立形式：{len(known):,}",
        f"- 结构性错误：{len(errors):,}",
        f"- 循环映射：{len(cycles):,}",
        f"- 多步目标（目标自身另有映射）：{len(chained_targets):,}",
        f"- known 与映射键重复：{len(overlap):,}", "",
        "## 独立交叉验证", "",
        "| 检查 | 数量 | 处理方式 |", "| --- | ---: | --- |",
        f"| ECDICT 明示不同词形关系 | {len(ecdict_disagreements):,} | 仅报告，不自动覆盖 |",
        f"| SPECIALIST 目标不在 ECDICT | {len(missing_targets):,} | 仅报告；专业词头允许存在 |",
        f"| ECDICT 可补充的唯一映射 | {len(additions):,} | 不自动并入主库 |",
        f"| WordNet Morphy 覆盖的映射 | {wordnet_covered:,} | 用于交叉验证 |",
        f"| WordNet Morphy 结果不同 | {len(wordnet_disagreements):,} | 仅报告，不自动覆盖 |", "",
        "## 数据来源锁定", "",
    ]
    for name, item in sources.items():
        lines.append(f"- {name}: `{item['release']}`, SHA-256 `{item['sha256']}`")
    lines += [
        "", "## 文件说明", "",
        "- `validation-errors.csv`：结构性错误；非空时禁止发布。",
        "- `conflicts.csv`：SPECIALIST 跨 EUI/词性的多候选记录。",
        "- `variant-resolutions.csv`：同 EUI 拼写变体的自动选择依据。",
        "- `changes.csv`：与上一版正式词库的完整新增、删除和修改差异。",
        "- `ecdict-disagreements.csv` / `wordnet-disagreements.csv`：独立来源差异。",
        "- `ecdict-candidate-additions.csv`：仅供后续评估，不会自动修改正式词库。",
        "", "运行时回归由 `build_lemma_dict.py --publish` 在本验证之前执行；任一检查失败均不会替换正式 JSON。",
    ]
    (report_dir / "validation-report.md").write_text("\n".join(lines) + "\n", encoding="utf-8")

    print(json.dumps(summary, ensure_ascii=False, indent=2))
    print(f"Validation report: {report_dir / 'validation-report.md'}")
    if errors:
        sys.exit(1)


if __name__ == "__main__":
    main()
