"""Public aliases for one native Orca prompt. No native identifiers or credentials."""

import json
from typing import Annotated, Literal

from fastapi import HTTPException
from pydantic import AfterValidator, BaseModel, ConfigDict, Field, field_validator

from .assistant_edits import TurnId, TurnTarget


def _nonblank(text):
    if not text.strip():
        raise ValueError("empty display label")
    return text


_LIMIT = 48 * 1024
_Text = Annotated[str, Field(pattern=r"^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]*$")]
_Label = Annotated[_Text, AfterValidator(_nonblank)]
_OptionId = Annotated[str, Field(pattern=r"^o[1-9][0-9]?$")]
_QuestionId = Annotated[str, Field(pattern=r"^q[1-4]$")]


class _Public(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class _Option(_Public):
    id: _OptionId
    label: _Label
    description: _Text | None = None
    preview: _Text | None = None
    intent: Literal["allow_once", "allow_always", "reject_once", "reject_always"] | None = None


class _Choices(_Public):
    options: list[_Option] = Field(max_length=64)

    @field_validator("options")
    @classmethod
    def ordered(cls, options):
        if any(option.id != f"o{i}" for i, option in enumerate(options, 1)):
            raise ValueError("invalid option aliases")
        return options


class _Approval(_Choices):
    id: TurnId
    kind: Literal["approval"]
    title: _Label
    toolName: _Text | None = None
    description: _Text | None = None
    detail: _Text | None = None
    decisionReason: _Text | None = None
    blockedPath: _Text | None = None
    personOnly: bool | None = None
    declineFeedback: bool | None = None
    options: list[_Option] = Field(min_length=1, max_length=64)


class _Question(_Choices):
    id: _QuestionId
    question: _Label
    header: _Text | None = None
    multiSelect: bool
    freeText: bool | None = None
    placeholder: _Text | None = None
    allowEmpty: bool | None = None
    initialValue: _Text | None = None
    skippable: bool | None = None


class _Questions(_Public):
    id: TurnId
    kind: Literal["question"]
    questions: list[_Question] = Field(min_length=1, max_length=4)


class Decision(TurnTarget):
    promptId: TurnId
    optionId: _OptionId
    feedback: _Text | None = Field(default=None, max_length=16384)


class Answer(_Public):
    questionId: _QuestionId
    optionIds: list[_OptionId] = Field(max_length=64)
    other: _Text | None = Field(default=None, max_length=_LIMIT)


class Answers(TurnTarget):
    promptId: TurnId
    answers: list[Answer] = Field(min_length=1, max_length=4)


def _encode(data):
    return json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode()


def public_prompt(reason, raw):
    """Fail closed to a plain Orca wait notice if any display field is unsafe."""
    try:
        if reason == "permission":
            card = _Approval.model_validate(raw)
        elif reason == "question":
            card = _Questions.model_validate(raw)
            if any(q.id != f"q{i}" or not (q.options or q.freeText) or any(o.intent for o in q.options)
                   for i, q in enumerate(card.questions, 1)):
                return None
        else:
            return None
        data = card.model_dump(exclude_none=True)
        if len(_encode(data)) <= _LIMIT:
            return data
    except ValueError:
        pass
    return None


def _valid_choice(prompt, body):
    if prompt["kind"] != "approval":
        return False
    option = next((o for o in prompt["options"] if o["id"] == body.optionId), None)
    if not option:
        return False
    if "feedback" not in body.model_fields_set:
        return True
    return (prompt.get("declineFeedback") and option.get("intent") == "reject_once"
            and body.feedback and body.feedback.strip() and len(body.feedback.encode("utf-16-le")) <= 32768)


def _valid_answers(prompt, body):
    if prompt["kind"] != "question" or len(prompt["questions"]) != len(body.answers):
        return False
    any_answer = False
    for q, answer in zip(prompt["questions"], body.answers):
        choices = set(answer.optionIds)
        if (answer.questionId != q["id"] or len(choices) != len(answer.optionIds)
                or not choices.issubset(o["id"] for o in q["options"])):
            return False
        typed = "other" in answer.model_fields_set
        if typed and (not q.get("freeText") or answer.other is None
                      or not (q.get("allowEmpty") or answer.other.strip())):
            return False
        count = len(choices) + int(typed)
        if (count == 0 and not q.get("skippable")) or (count > 1 and not q["multiSelect"]):
            return False
        any_answer |= count > 0
    return any_answer


def response_command(prompt, body, sequence):
    if not prompt or body.promptId != prompt["id"]:
        raise HTTPException(409, "这项请求已过期，请查看最新的审批或问题。")
    valid = _valid_choice(prompt, body) if isinstance(body, Decision) else _valid_answers(prompt, body)
    if not valid:
        raise HTTPException(422, "请按当前请求选择选项或填写答案。")
    payload = _encode({"id": sequence, **body.model_dump(exclude={"turnId"}, exclude_none=True)})
    if len(payload) > _LIMIT:
        raise HTTPException(413, "本次回复过长，请缩短后再提交。")
    return payload + b"\n"
