"""OneJev System One prompt rendering and answer slots.

Ported from Flide's ``flide_onejev`` prompt/format modules (https://github.com/OmniJev/Flide, Apache-2.0)
for the official OmniJev/OneJev1.6-0.8B checkpoint: the same ``onejev-labels-v2`` template, option layout and
A..Z + two-letter answer-slot labels, so the model sees exactly the prompts it was trained on.
"""
from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Any, Sequence

PROMPT_VERSION = "onejev-labels-v2"

SYSTEM_PROMPT = (
    "Apply the question to the state. Choose exactly one of the listed options. "
    "Respond with only its uppercase letter, with no explanation or reasoning."
)

LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
_NOT_ONE_TOKEN = {"BQ", "BZ", "CJ", "CQ", "CZ", "DQ", "DZ", "EJ", "EY", "FJ", "FQ", "FV", "FZ", "GJ", "GK", "GQ", "GZ",
                  "HJ", "IY", "JF", "JG", "JH", "JL", "JN", "JQ"}
SLOT_LABELS: tuple[str, ...] = tuple(
    list(LETTERS) + [a + b for a in LETTERS for b in LETTERS if a + b not in _NOT_ONE_TOKEN][: 256 - len(LETTERS)])
MAX_SLOTS = len(SLOT_LABELS)

NOUL_DEFAULT_INSTRUCTIONS = "Is the statement true, or is the answer to the question yes?"
NOUL_DEFAULT_TRUE = "the statement is true / the answer is yes"
NOUL_DEFAULT_FALSE = "the statement is false / the answer is no"


def entry_text(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value.strip()
    return json.dumps(value, ensure_ascii=False, indent=2)


@dataclass
class RenderedQuestion:
    qid: str
    kind: str
    labels: list[str]
    descriptions: list[Any]
    suffix: str
    n_slots: int = field(init=False)

    def __post_init__(self) -> None:
        self.n_slots = len(self.labels)


def _options_block(names: Sequence[str], descriptions: Sequence[Any]) -> str:
    lines = []
    for letter, name, desc in zip(SLOT_LABELS, names, descriptions):
        text = entry_text(desc)
        if text:
            lines.append(f"{letter}. {name}: {text}")
        else:
            lines.append(f"{letter}. {name}")
    return "\n".join(lines)


def render_question(qid: str, q: dict) -> RenderedQuestion:
    kind = q.get("type")
    if kind == "noul":
        instructions = entry_text(q.get("instructions")) or NOUL_DEFAULT_INSTRUCTIONS
        labels = ["yes", "no"]
        names = ["yes", "no"]
        descs = [NOUL_DEFAULT_TRUE, NOUL_DEFAULT_FALSE]
    elif kind == "choice":
        instructions = entry_text(q.get("instructions")) or "Which option applies to the state?"
        criteria = q.get("criteria") or {}
        labels = list(criteria.keys())
        names = list(labels)
        descs = [criteria[k] for k in labels]
    elif kind == "score":
        instructions = entry_text(q.get("instructions")) or "Which level describes the state?"
        criteria = q.get("criteria") or []
        labels = [str(i) for i in range(len(criteria))]
        names = [f"level {i}" for i in range(len(criteria))]
        descs = list(criteria)
    else:
        raise ValueError(f"unsupported question type {kind!r}")
    if not 2 <= len(labels) <= MAX_SLOTS:
        raise ValueError(f"{len(labels)} options: between 2 and {MAX_SLOTS} are supported")
    letters = list(SLOT_LABELS[: len(labels)])
    header = "Question:" if kind != "score" else "Rate the state:"
    answer_line = (
        "Answer with one letter: {letters}." if len(letters) <= len(LETTERS) else "Answer with one label: {letters}."
    ).format(letters=", ".join(letters))
    suffix = (
        f"{header} {instructions}\n\n"
        f"Options:\n{_options_block(names, descs)}\n\n"
        f"{answer_line}"
    )
    return RenderedQuestion(qid=qid, kind=kind, labels=labels, descriptions=descs, suffix=suffix)


def render_state(state: Any) -> str:
    if state is None:
        return ""
    if isinstance(state, str):
        return state
    return json.dumps(state, ensure_ascii=False, indent=2)


def state_block(state: Any) -> str:
    return f"<state>\n{render_state(state)}\n</state>\n\n"


def build_messages(state: Any, suffix: str) -> list[dict[str, str]]:
    return [
        {"role": "system", "content": SYSTEM_PROMPT},
        {"role": "user", "content": state_block(state) + suffix},
    ]


def build_slots(tokenizer) -> tuple[list[str], list[int]]:
    """Slot labels that are single round-trip tokens in the checkpoint's tokenizer (A..Z required)."""

    def one(label: str) -> int | None:
        enc = tokenizer.encode(label, add_special_tokens=False)
        if len(enc) == 1 and tokenizer.decode(enc) == label:
            return int(enc[0])
        return None

    ids = [one(label) for label in LETTERS]
    if any(i is None for i in ids):
        bad = [label for label, i in zip(LETTERS, ids) if i is None]
        raise ValueError(f"answer slots {bad} are not single round-trip tokens")
    labels = list(LETTERS)
    for label in SLOT_LABELS[len(LETTERS):]:
        token = one(label)
        if token is None:
            break
        labels.append(label)
        ids.append(token)
    # Only keep a contiguous prefix whose two-letter labels are all single tokens.
    if len(labels) != len(ids):
        labels, ids = labels[: len(ids)], ids[: len(labels)]
    return labels, [int(i) for i in ids if i is not None]
