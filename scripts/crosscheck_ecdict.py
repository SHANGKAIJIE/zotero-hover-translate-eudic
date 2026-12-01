#!/usr/bin/env python3
"""
Cross-validate src/data/lemma_dict.json against ECDICT's `exchange` field.

ECDICT (MIT, https://github.com/skywind3000/ECDICT) records, for every
headword, its inflected forms:  p: past  d: participle  i: -ing  3: 3rd sg
r: comparative  t: superlative  s: plural  0: lemma(stem).  Reversing that
gives an independent, headword-centric form→lemma index to check SPECIALIST against.

Usage:  python scripts/crosscheck_ecdict.py [path/to/ecdict.csv]
"""

import csv
import json
import os
import re
import sys
from collections import defaultdict

csv.field_size_limit(1 << 30)
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT_CSV = os.path.join(ROOT, "scripts", ".lemma_probe_out", "cache", "ecdict.csv")
ALPHA = re.compile(r"^[a-z]+$")


def main():
    path = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_CSV
    head = {}                      # headword → (frq, bnc, tag, oxford, collins)
    rev = defaultdict(set)         # inflected form → {headwords}
    freq = {}
    with open(path, encoding="utf-8") as f:
        for row in csv.DictReader(f):
            w = (row.get("word") or "").strip().lower()
            if not ALPHA.match(w):
                continue
            try:
                frq = int(row.get("frq") or 0)
            except ValueError:
                frq = 0
            try:
                bnc = int(row.get("bnc") or 0)
            except ValueError:
                bnc = 0
            head[w] = (frq, bnc, row.get("tag") or "", row.get("oxford") or "", row.get("collins") or "")
            freq[w] = max(frq, 0) + max(bnc, 0) * 10
            ex = row.get("exchange") or ""
            if not ex:
                continue
            for part in ex.split("/"):
                if ":" not in part:
                    continue
                k, v = part.split(":", 1)
                v = v.strip().lower()
                if k in "pdi3rts" and ALPHA.match(v) and v != w:
                    rev[v].add(w)

    lemma_map = json.load(open(os.path.join(ROOT, "src", "data", "lemma_dict.json"), encoding="utf-8"))
    known = set(json.load(open(os.path.join(ROOT, "src", "data", "lemma_known.json"), encoding="utf-8")).split())

    # (a) SPECIALIST maps form→X, ECDICT says the form belongs to other headwords only
    disagree = []
    for form, lemma in lemma_map.items():
        alts = rev.get(form)
        if alts and lemma not in alts:
            disagree.append((freq.get(form, 0), form, lemma, "/".join(sorted(alts)), form in head))
    disagree.sort(reverse=True)

    # (b) ECDICT knows an inflection that SPECIALIST has neither as form nor headword
    additions = []
    for form, alts in rev.items():
        if form in lemma_map or form in known or len(alts) != 1:
            continue
        lemma = next(iter(alts))
        if lemma not in known:
            continue  # lemma unknown to SPECIALIST as well → skip, keeps the table conservative
        additions.append((freq.get(form, 0), form, lemma))
    additions.sort(reverse=True)

    # (c) SPECIALIST changes the stem although the form is a standalone ECDICT headword
    stem_change = []
    for form, lemma in lemma_map.items():
        if form in head and not lemma.startswith(form[:3]) and not form.startswith(lemma[:3]):
            stem_change.append((freq.get(form, 0), form, lemma))
    stem_change.sort(reverse=True)

    out = os.path.join(ROOT, "scripts", ".lemma_probe_out")
    os.makedirs(out, exist_ok=True)
    with open(os.path.join(out, "ecdict_disagree.txt"), "w", encoding="utf-8") as f:
        for n, form, lemma, alts, is_head in disagree:
            f.write(f"{form:22} SPECIALIST={lemma:18} ECDICT={alts:28} {'[form is headword]' if is_head else ''}\n")
    with open(os.path.join(out, "ecdict_additions.txt"), "w", encoding="utf-8") as f:
        for n, form, lemma in additions:
            f.write(f"{form:26} -> {lemma}\n")
    with open(os.path.join(out, "ecdict_stem_change.txt"), "w", encoding="utf-8") as f:
        for n, form, lemma in stem_change:
            f.write(f"{form:22} -> {lemma}\n")

    print(f"ECDICT headwords        : {len(head)}")
    print(f"ECDICT inflected forms  : {len(rev)}")
    print(f"(a) disagreements       : {len(disagree)}")
    print(f"(b) candidate additions : {len(additions)}")
    print(f"(c) stem-changing maps  : {len(stem_change)}")
    print("--- (a) top 40 by frequency ---")
    for n, form, lemma, alts, is_head in disagree[:40]:
        print(f"  {form:18} SPECIALIST={lemma:16} ECDICT={alts}")
    print("--- (b) top 40 by frequency ---")
    for n, form, lemma in additions[:40]:
        print(f"  {form:24} -> {lemma}")


if __name__ == "__main__":
    main()
