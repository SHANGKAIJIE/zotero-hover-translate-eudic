#!/usr/bin/env python3
"""Build the offline lemma tables from the hash-locked SPECIALIST Lexicon.

The cleaning and category mapping follow Stanza's Apache-2.0 SPECIALIST
converter, with one important addition: spelling variants are grouped by EUI.
Within one EUI, wordfreq and ECDICT select the common representative instead of
silently dropping calories→calorie or cookies→cookie as ambiguous.  Different
EUIs remain visible in reports and are never treated as spelling variants.

Outputs are staged under scripts/.lemma_build by default.  --publish runs the
879-case runtime regression and the independent validator before atomically
replacing src/data/lemma_dict.json and lemma_known.json.

Build-time requirement: python -m pip install -r scripts/lemma-requirements.txt
Runtime requirement: none; only the two generated JSON files are bundled.
"""

from __future__ import annotations

import argparse
import csv
import json
import os
import re
import subprocess
import sys
from collections import Counter, defaultdict
from functools import lru_cache
from pathlib import Path

from wordfreq import zipf_frequency

from lemma_policy import BOTH_MAP, KEEP_ADJ, KEEP_ER, KEEP_ING, OVERRIDES

ROOT = Path(__file__).resolve().parent.parent
LOCK = ROOT / "scripts" / "lemma_sources.lock.json"
ALPHA = re.compile(r"^[a-z]+$")
VOWELS = "aeiou"
CATEGORY_MAP = {1: "adj", 2: "adv", 128: "noun", 1024: "verb"}
FREQ_SWITCH_RATIO = 3.0

# Closed-class words can also look like inflections of an unrelated open-class
# entry (his→hi, us→u).  This is a grammatical safeguard, not a word-error list.
FUNCTION_WORDS = {
    "a", "an", "the", "i", "you", "he", "she", "it", "we", "they",
    "me", "him", "her", "us", "them", "my", "your", "his", "its",
    "our", "their", "mine", "yours", "hers", "ours", "theirs",
    "this", "that", "these", "those", "who", "whom", "whose", "which",
    "what", "as", "than", "then", "once", "both", "such", "yes", "no",
    "can", "will", "would", "could", "should", "might", "must", "shall",
}


def _inflection_set(lemma: str) -> set[str]:
    forms = {
        lemma + "s", lemma + "es", lemma + "ed", lemma + "d",
        (lemma[:-1] if lemma.endswith("e") else lemma) + "ing",
    }
    if lemma.endswith("y") and len(lemma) > 1 and lemma[-2] not in VOWELS:
        forms |= {lemma[:-1] + "ies", lemma[:-1] + "ied"}
    if (
        len(lemma) >= 3
        and lemma[-1] not in VOWELS
        and lemma[-1] not in "wxy"
        and lemma[-2] in VOWELS
        and lemma[-3] not in VOWELS
    ):
        forms |= {lemma + lemma[-1] + "ed", lemma + lemma[-1] + "ing"}
    return forms


@lru_cache(maxsize=None)
def _count(word: str) -> float:
    value = zipf_frequency(word, "en")
    return 10**value if value > 0 else 0.0


def lexeme_weights(candidates: set[str]) -> dict[str, float]:
    """Compare candidate lexemes without counting a shared inflection twice."""
    inflections = {word: _inflection_set(word) for word in candidates}
    words = list(candidates)
    collide = any(
        inflections[words[i]] & inflections[words[j]]
        for i in range(len(words))
        for j in range(i + 1, len(words))
    )
    if collide:
        return {word: _count(word) for word in candidates}
    return {
        word: _count(word) + sum(_count(form) for form in sorted(inflections[word]))
        for word in candidates
    }


def regular_derives(form: str, lemma: str) -> bool:
    """Whether a surface form is a regular inflection of the proposed lemma."""
    if not lemma:
        return False
    candidates: set[str] = set()
    if lemma.endswith("e"):
        candidates |= {
            lemma + "s", lemma + "d", lemma[:-1] + "ing",
            lemma + "r", lemma + "st", lemma + "rs",
        }
    else:
        candidates |= {lemma + "s", lemma + "ed", lemma + "ing", lemma + "er", lemma + "est"}
        if lemma.endswith("y") and len(lemma) > 1 and lemma[-2] not in VOWELS:
            candidates |= {
                lemma[:-1] + "ies", lemma[:-1] + "ied",
                lemma[:-1] + "ier", lemma[:-1] + "iest",
            }
        if lemma.endswith(("ss", "sh", "ch", "x", "z", "o")):
            candidates.add(lemma + "es")
        if lemma.endswith("f"):
            candidates.add(lemma[:-1] + "ves")
        if lemma.endswith("fe"):
            candidates.add(lemma[:-2] + "ves")
    if (
        len(lemma) >= 3
        and lemma[-1] not in VOWELS
        and lemma[-1] not in "wxy"
        and lemma[-2] in VOWELS
        and lemma[-3] not in VOWELS
    ):
        doubled = lemma + lemma[-1]
        candidates |= {doubled + "ed", doubled + "ing", doubled + "er", doubled + "est"}
    return form in candidates


def pos_priority(form: str) -> tuple[str, ...]:
    if form.endswith(("ies", "ves", "es", "s")):
        return "noun", "verb", "adj", "adv"
    if form.endswith("ed"):
        return "verb", "adj", "noun", "adv"
    if form.endswith("ing"):
        return "verb", "adj", "noun", "adv"
    if form.endswith(("er", "est")):
        return "adj", "adv", "noun", "verb"
    return "verb", "noun", "adj", "adv"


def load_ecdict(path: Path) -> tuple[set[str], dict[str, int]]:
    """Load independent headword/frequency evidence; no mappings are imported."""
    csv.field_size_limit(1 << 30)
    headwords: set[str] = set()
    frequency: dict[str, int] = {}
    with path.open(encoding="utf-8", newline="") as handle:
        for row in csv.DictReader(handle):
            word = (row.get("word") or "").strip().lower()
            if not ALPHA.fullmatch(word):
                continue
            headwords.add(word)
            try:
                frq = max(int(row.get("frq") or 0), 0)
                bnc = max(int(row.get("bnc") or 0), 0)
            except ValueError:
                frq = bnc = 0
            frequency[word] = frq + bnc * 10
    return headwords, frequency


def select_variant(candidates: set[str], ecdict: set[str], frequency: dict[str, int]) -> str:
    """Deterministically select a common spelling inside one lexical EUI."""
    return sorted(
        candidates,
        key=lambda word: (
            -zipf_frequency(word, "en"),
            -frequency.get(word, 0),
            word not in ecdict,
            word,
        ),
    )[0]


def read_specialist(
    path: Path, ecdict: set[str], frequency: dict[str, int]
) -> tuple[dict, dict, list[dict], Counter]:
    groups: dict[tuple[str, str, str], set[str]] = defaultdict(set)
    skipped: Counter = Counter()
    raw_rows = 0
    with path.open(encoding="utf-8") as handle:
        for line_number, line in enumerate(handle, 1):
            line = line.rstrip("\r\n")
            if not line:
                continue
            raw_rows += 1
            pieces = line.split("|")
            if len(pieces) < 6:
                raise ValueError(f"{path}:{line_number}: expected six |-separated fields")
            form, category, _inflection, eui, lemma, _citation = pieces[:6]
            pos = CATEGORY_MAP.get(int(category))
            if pos is None:
                skipped["category"] += 1
                continue
            # The runtime accepts lowercase alphabetic single words only.  This
            # also removes multiword terms, negated contractions, notation and
            # proper names while retaining ordinary English spelling variants.
            if not ALPHA.fullmatch(form) or not ALPHA.fullmatch(lemma):
                skipped["non_runtime_word"] += 1
                continue
            groups[(form, pos, eui)].add(lemma)

    by_pos: dict[str, dict[str, list[str]]] = {}
    provenance: dict[str, list[dict]] = defaultdict(list)
    variants: list[dict] = []
    for (form, pos, eui), candidates in sorted(groups.items()):
        selected = select_variant(candidates, ecdict, frequency)
        by_pos.setdefault(form, {}).setdefault(pos, []).append(selected)
        provenance[form].append(
            {"pos": pos, "eui": eui, "selected": selected, "candidates": sorted(candidates)}
        )
        if len(candidates) > 1:
            variants.append(
                {"form": form, "pos": pos, "eui": eui, "selected": selected,
                 "alternatives": "/".join(sorted(candidates))}
            )
    for positions in by_pos.values():
        for pos in positions:
            positions[pos] = sorted(set(positions[pos]))
    skipped["raw_rows"] = raw_rows
    skipped["eui_groups"] = len(groups)
    return by_pos, provenance, variants, skipped


def pick(form: str, by_pos: dict[str, list[str]]) -> tuple[str | None, str | None]:
    """Choose one lemma using reviewed POS and conservative frequency policies."""
    chosen = None
    for prefer_regular in (False, True):
        for pos in pos_priority(form):
            for lemma in by_pos.get(pos, []):
                if lemma == form:
                    continue
                if regular_derives(form, lemma) == prefer_regular:
                    chosen = lemma
                    break
            if chosen:
                break
        if chosen:
            break
    if chosen is None:
        return None, None
    candidates = {
        lemma for lemmas in by_pos.values() for lemma in lemmas if lemma != form
    }
    if len(candidates) < 2:
        return chosen, None
    weights = lexeme_weights(candidates)
    best = sorted(weights, key=lambda word: (-weights[word], word))[0]
    if best != chosen and weights[best] >= FREQ_SWITCH_RATIO * weights[chosen]:
        return best, chosen
    return chosen, None


def write_csv(path: Path, fieldnames: list[str], rows: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8-sig", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=fieldnames)
        writer.writeheader()
        writer.writerows(rows)


def atomic_json(path: Path, value: object, compact: bool = False) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    with temporary.open("w", encoding="utf-8", newline="\n") as handle:
        if compact:
            json.dump(value, handle, separators=(",", ":"), sort_keys=True)
        else:
            json.dump(value, handle, ensure_ascii=False, indent=2, sort_keys=True)
            handle.write("\n")
    os.replace(temporary, path)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--publish", action="store_true", help="publish only after all checks pass")
    parser.add_argument(
        "--output-dir", type=Path, default=ROOT / "scripts" / ".lemma_build"
    )
    parser.add_argument(
        "--report-dir", type=Path, default=ROOT / "reports" / "lemma"
    )
    args = parser.parse_args()
    output_dir = args.output_dir.resolve()
    report_dir = args.report_dir.resolve()

    lock = json.loads(LOCK.read_text(encoding="utf-8"))
    sources = lock["sources"]
    specialist = ROOT / sources["specialist"]["path"]
    ecdict_path = ROOT / sources["ecdict"]["path"]
    ecdict, ecdict_frequency = load_ecdict(ecdict_path)
    by_pos, provenance, variants, stats = read_specialist(
        specialist, ecdict, ecdict_frequency
    )

    lemma_map: dict[str, str] = {}
    decisions: Counter = Counter()
    frequency_switches: list[dict] = []
    both_irregular: list[dict] = []
    conflict_rows: list[dict] = []

    for form, positions in by_pos.items():
        all_lemmas = [lemma for values in positions.values() for lemma in values]
        non_self = [lemma for lemma in all_lemmas if lemma != form]
        candidates = sorted(set(non_self))
        if len(candidates) > 1:
            conflict_rows.append(
                {
                    "form": form,
                    "candidates": "/".join(candidates),
                    "entries": ";".join(
                        f"{item['pos']}:{item['eui']}:{item['selected']}"
                        for item in provenance[form]
                    ),
                }
            )

        if form in FUNCTION_WORDS:
            decisions["function_keep"] += 1
            continue
        if form in OVERRIDES:
            target = OVERRIDES[form]
            decisions["policy_override"] += 1
        elif form in KEEP_ADJ or form in KEEP_ING or form in KEEP_ER:
            decisions["lexicalised_keep"] += 1
            continue
        elif not non_self:
            decisions["headword_keep"] += 1
            continue
        elif form in all_lemmas:
            if form.endswith("ics"):
                decisions["ics_keep"] += 1
                continue
            if form.endswith(("er", "est")):
                adjectives = [
                    lemma for lemma in positions.get("adj", []) + positions.get("adv", [])
                    if lemma != form
                ]
                if not adjectives:
                    decisions["er_noun_keep"] += 1
                    continue
            if form.endswith("ing") and "verb" not in positions:
                decisions["ing_nonverb_keep"] += 1
                continue
            target, switched_from = pick(form, positions)
            if switched_from:
                frequency_switches.append(
                    {"form": form, "rule_choice": switched_from, "frequency_choice": target}
                )
            if target is None or target == form:
                decisions["both_no_target_keep"] += 1
                continue
            if not regular_derives(form, target):
                if form not in BOTH_MAP:
                    both_irregular.append({"form": form, "candidate": target})
                    decisions["both_irregular_keep"] += 1
                    continue
                target = BOTH_MAP[form]
                if target == form:
                    decisions["both_policy_keep"] += 1
                    continue
            decisions["both_mapped"] += 1
        else:
            target, switched_from = pick(form, positions)
            if switched_from:
                frequency_switches.append(
                    {"form": form, "rule_choice": switched_from, "frequency_choice": target}
                )
            if target is None or target == form:
                decisions["pure_no_target_keep"] += 1
                continue
            decisions["pure_mapped"] += 1
        if target and target != form:
            lemma_map[form] = target

    # Apply reviewed policies even if the current upstream release lacks a row.
    extra_known: set[str] = set()
    for form, target in OVERRIDES.items():
        if form in by_pos:
            continue
        if target != form:
            lemma_map[form] = target
        else:
            extra_known.add(form)

    all_lemmas = {
        lemma for positions in by_pos.values() for values in positions.values() for lemma in values
    }
    known = {
        word for word in (set(by_pos) | all_lemmas | extra_known) if word not in lemma_map
    }
    if not lemma_map or not known:
        raise RuntimeError("refusing to build empty lemma tables")

    atomic_json(output_dir / "lemma_dict.json", lemma_map, compact=True)
    atomic_json(output_dir / "lemma_known.json", " ".join(sorted(known)), compact=True)

    previous_path = ROOT / "src" / "data" / "lemma_dict.json"
    previous = json.loads(previous_path.read_text(encoding="utf-8")) if previous_path.exists() else {}
    changes = []
    for form in sorted(set(previous) | set(lemma_map)):
        old = previous.get(form, form)
        new = lemma_map.get(form, form)
        if old == new:
            continue
        change_type = "added" if form not in previous else "removed" if form not in lemma_map else "changed"
        changes.append({"form": form, "old": old, "new": new, "type": change_type})

    write_csv(report_dir / "conflicts.csv", ["form", "candidates", "entries"], conflict_rows)
    write_csv(
        report_dir / "variant-resolutions.csv",
        ["form", "pos", "eui", "selected", "alternatives"], variants,
    )
    write_csv(
        report_dir / "frequency-switches.csv",
        ["form", "rule_choice", "frequency_choice"], frequency_switches,
    )
    write_csv(
        report_dir / "both-irregular-kept.csv", ["form", "candidate"], both_irregular,
    )
    write_csv(report_dir / "changes.csv", ["form", "old", "new", "type"], changes)

    report = {
        "schema": 1,
        "source": "SPECIALIST Lexicon inflVars.data",
        "source_lock": "scripts/lemma_sources.lock.json",
        "cleaning_reference": "Stanza convert_en_specialist.py (Apache-2.0), adapted",
        "counts": {
            **stats,
            "alpha_forms": len(by_pos),
            "known_headwords": len(known),
            "lemma_map_entries": len(lemma_map),
            "eui_variant_groups_resolved": len(variants),
            "multi_candidate_forms": len(conflict_rows),
            "frequency_switches": len(frequency_switches),
            "both_irregular_kept": len(both_irregular),
            "changes_from_previous": len(changes),
        },
        "decisions": dict(sorted(decisions.items())),
        "policy": {
            "reviewed_overrides": len(OVERRIDES),
            "reviewed_both_map": len(BOTH_MAP),
            "keep_adj": len(KEEP_ADJ),
            "keep_ing": len(KEEP_ING),
            "keep_er": len(KEEP_ER),
            "function_words": len(FUNCTION_WORDS),
        },
        "outputs": {
            "lemma_dict_bytes": (output_dir / "lemma_dict.json").stat().st_size,
            "lemma_known_bytes": (output_dir / "lemma_known.json").stat().st_size,
        },
    }
    atomic_json(report_dir / "build-report.json", report)
    print(json.dumps(report["counts"], indent=2))
    print(f"lemma_map entries: {len(lemma_map)}")
    print(f"known headwords  : {len(known)}")
    print(f"staged tables    : {output_dir}")

    probe = [
        "node", str(ROOT / "scripts" / "lemma_probe.mjs"),
        "--file", str(ROOT / "scripts" / "lemma_testcases.txt"), "--check",
        "--data-dir", str(output_dir),
    ]
    subprocess.run(probe, cwd=ROOT, check=True)
    subprocess.run(
        [
            sys.executable, str(ROOT / "scripts" / "validate_lemma_dict.py"),
            "--data-dir", str(output_dir), "--report-dir", str(report_dir),
        ],
        cwd=ROOT, check=True,
    )

    if args.publish:
        destination = ROOT / "src" / "data"
        for name in ("lemma_dict.json", "lemma_known.json"):
            source = output_dir / name
            target = destination / name
            if source.resolve() != target.resolve():
                temporary = target.with_suffix(target.suffix + ".tmp")
                target.parent.mkdir(parents=True, exist_ok=True)
                temporary.write_bytes(source.read_bytes())
                os.replace(temporary, target)
        print(f"Published validated tables to {destination}")
    else:
        print("Tables were validated but not published; rerun with --publish to install them.")


if __name__ == "__main__":
    main()
