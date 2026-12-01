"""Reviewed v0.3.8 compatibility policies for the plugin's one-word/one-lemma API.

These are a frozen regression baseline, not part of the upstream data-update path.
New SPECIALIST releases are processed automatically; do not add routine missing
words here.  A change to this file is a product-policy decision and must be
explained in the validation report.
"""

# Ambiguous or lexicalised forms whose established plugin behaviour is retained.
# value == key means that the surface form is intentionally preserved.
OVERRIDES = {
    "ground": "ground", "wound": "wound", "lay": "lay", "left": "left",
    "bit": "bit", "shot": "shot", "bound": "bound", "means": "means",
    "better": "better", "worse": "worse", "best": "best", "worst": "worst",
    "less": "less", "least": "least", "most": "most", "more": "more",
    "further": "further", "would": "would", "could": "could",
    "should": "should", "might": "might",
    "rose": "rise", "saw": "see", "found": "find",
    "am": "be", "are": "be", "were": "be",
    "axes": "axis", "bases": "basis", "analyses": "analysis",
    "diagnoses": "diagnosis", "syntheses": "synthesis",
    "hypotheses": "hypothesis", "ellipses": "ellipsis",
    "indices": "index", "lives": "life", "leaves": "leave",
    "alumni": "alumnus", "media": "media", "data": "data",
    "skied": "ski", "skis": "ski", "skiing": "ski",
    "tinged": "tinge", "tinges": "tinge", "tinging": "tinge",
    "mimicked": "mimic", "mimicking": "mimic", "mimics": "mimic",
    "laden": "laden", "bespoke": "bespoke",
    "staves": "stave", "boded": "bode", "furthest": "furthest",
    "oxen": "ox", "brethren": "brother", "thanks": "thanks",
    "programmed": "program", "programming": "program",
    "calorie": "calorie", "drawings": "drawing", "spectacled": "spectacle",
    "pants": "pants", "clothes": "clothes", "trousers": "trousers",
    "scissors": "scissors", "jeans": "jeans", "glasses": "glasses",
    "shorts": "shorts", "pliers": "pliers", "tongs": "tongs",
    "binoculars": "binoculars", "headquarters": "headquarters",
    "shambles": "shambles", "outskirts": "outskirts", "belongings": "belongings",
    "earnings": "earnings", "surroundings": "surroundings",
    "proceedings": "proceedings", "savings": "savings", "dregs": "dregs",
}

# Reviewed irregular mappings for forms which are also independent headwords.
BOTH_MAP = {
    "sunk": "sink", "drunk": "drink", "swollen": "swell", "shown": "show",
    "shaven": "shave", "proven": "prove", "stricken": "strike",
    "torn": "tear", "worn": "wear", "born": "born", "fell": "fall",
    "bore": "bear", "lit": "light", "hung": "hang", "lied": "lie",
    "met": "meet", "sank": "sink", "stank": "stink", "rung": "ring",
    "sprung": "spring", "swum": "swim", "dug": "dig", "stuck": "stick",
    "spent": "spend", "sold": "sell", "told": "tell", "built": "build",
    "sent": "send", "lent": "lend", "bent": "bend", "crept": "creep",
    "slept": "sleep", "swept": "sweep", "wept": "weep", "felt": "feel",
    "kept": "keep", "held": "hold", "led": "lead", "fed": "feed",
    "bred": "breed", "fled": "flee", "shed": "shed", "rid": "rid",
    "span": "span", "bacteria": "bacterium", "being": "be",
    "broke": "break", "broken": "break", "crossbred": "crossbreed",
    "done": "do", "drawn": "draw", "driven": "drive", "drove": "drive",
    "dying": "die", "fallen": "fall", "forbidden": "forbid",
    "frozen": "freeze", "ganglia": "ganglion", "given": "give",
    "inbred": "inbreed", "interwoven": "interweave", "known": "know",
    "mistaken": "mistake", "opera": "opus", "overgrown": "overgrow",
    "redrawn": "redraw", "rewound": "rewind", "spoke": "speak",
    "thought": "think", "unbound": "unbind", "undone": "undo",
    "withdrawn": "withdraw", "unsaid": "unsay", "forsaken": "forsake",
    # Preserve the reviewed v0.3.8 verb policy when SPECIALIST 2026 also lists
    # the surface form as an independent adjective, noun or verb entry.
    "paid": "pay", "sat": "sit", "lost": "lose", "understood": "understand",
    "written": "write", "spoken": "speak", "woven": "weave",
    "sworn": "swear", "borne": "bear", "lying": "lie", "tying": "tie",
}

KEEP_ADJ = {
    "tired", "bored", "pleased", "gifted", "skilled", "talented",
    "complicated", "sophisticated", "exhausted", "outdated", "elated",
    "jaded", "spirited", "antiquated", "beloved", "blessed", "aged",
    "jagged", "ragged", "wicked", "naked", "wretched", "crooked",
    "learned", "sacred", "dogged", "rugged", "alleged",
}

KEEP_ING = {
    "meeting", "building", "painting", "feeling", "meaning", "setting",
    "understanding", "beginning", "learning", "training", "planning",
    "morning", "evening", "wedding", "ceiling", "clothing", "lighting",
    "heating", "landing", "finding", "saving", "warning", "opening",
    "dwelling", "gathering", "offering", "shopping", "hearing",
    "farming", "camping", "fishing", "hunting", "bowling", "boxing",
    "dancing", "singing", "coaching", "marketing", "cooking", "banking",
    "teaching", "parenting", "shipping", "trading", "molding", "plumbing",
    "wiring", "spelling", "sailing", "surfing", "timing", "earnings",
    "belongings", "surroundings", "mapping", "coupling", "imaging",
    "monitoring", "scaling", "sampling", "screening", "clustering",
    "coding", "shading", "rendering", "engineering", "processing",
    "housing", "parking", "loading", "underlying", "outstanding",
    "ongoing", "surrounding", "appealing", "advertising", "accounting",
    "nursing", "proceeding",
}

KEEP_ER = {
    "lower", "former", "latter", "elder", "inner", "outer", "upper",
    "under", "over", "other", "either", "neither", "rather", "together",
    "utter", "steer", "queer", "sober", "ginger", "hemisphere", "atmosphere",
    "sister", "brother", "mother", "father", "daughter", "weather",
    "order", "offer", "suffer", "whisper", "answer", "master", "summer",
    "winter", "river", "danger", "corner", "copper", "silver", "rubber",
    "leather", "feather", "number", "water", "paper", "power", "matter",
    "letter", "member", "partner", "manager", "officer", "teacher",
    "worker", "player", "driver", "writer", "reader", "speaker", "leader",
    "computer", "printer", "scanner", "server", "browser", "farmer",
    "banker", "lawyer", "soldier", "butcher", "baker", "barber",
    "carpenter", "painter", "plumber", "designer", "engineer",
    "programmer", "developer", "researcher", "dancer", "singer", "runner",
    "swimmer", "fighter", "buyer", "seller", "owner", "maker", "builder",
    "beginner", "foreigner", "stranger", "prisoner", "passenger",
    "container", "explorer", "adventurer", "photographer", "imager",
}
