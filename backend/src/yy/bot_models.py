"""Strict inputs and public choices shared by native Orca Bot forms."""

from pydantic import BaseModel, ConfigDict, Field, field_validator


class LiveConnection(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    connect: bool


class ConfirmCreationAction(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    confirm: bool

    @field_validator("confirm")
    @classmethod
    def explicit_confirmation(cls, value):
        if value is not True:
            raise ValueError("confirmation required")
        return value


class BotCreationFields(ConfirmCreationAction):
    # The local host and Bot name are fixed. Only the form fields cross this boundary.
    purpose: str = Field(min_length=1, max_length=1000, pattern=r"\S")
    agent: str | None = Field(None, pattern=r"^[a-zA-Z0-9._-]{1,64}$")
    model: str | None = Field(None, min_length=1, max_length=512)
    effort: str | None = Field(None, min_length=1, max_length=128)
    permissionMode: str | None = Field(None, pattern=r"^[a-zA-Z0-9._-]{1,64}$")

    @field_validator("purpose")
    @classmethod
    def clean_purpose(cls, value):
        if "\0" in value:
            raise ValueError("invalid identity")
        return value.strip()

    @field_validator("model", "effort")
    @classmethod
    def valid_choice(cls, value):
        if value is not None and (not value.isprintable() or value != value.strip()):
            raise ValueError("invalid choice")
        return value


class EffortChoice(BaseModel):
    model_config = ConfigDict(strict=True)
    id: str
    label: str


class ModelChoice(EffortChoice):
    efforts: list[EffortChoice]


class AgentChoice(BaseModel):
    model_config = ConfigDict(strict=True)
    id: str
    models: list[ModelChoice]
    permissions: list[str]


class CreationOptions(BaseModel):
    # Only the public fields below can be returned from the local bridge.
    model_config = ConfigDict(strict=True)
    defaultAgent: str
    agents: list[AgentChoice]
