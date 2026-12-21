"""Exercise the example tool loops without installing providers in the backend."""

import json
import runpy
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

EXAMPLES = Path(__file__).resolve().parents[1] / "examples" / "python"


@pytest.fixture(autouse=True)
def offline(monkeypatch):
    tracing = Mock()
    tracing.observe.side_effect = lambda **kwargs: lambda fn: fn
    monkeypatch.setitem(sys.modules, "traceroot", tracing)
    monkeypatch.setitem(sys.modules, "dotenv", Mock(find_dotenv=lambda: None))


def test_gemini_preserves_call_ids_and_accepts_missing_arguments(monkeypatch):
    types = Mock(Content=SimpleNamespace, Part=SimpleNamespace, FunctionResponse=SimpleNamespace)
    genai = Mock(types=types)
    monkeypatch.setitem(sys.modules, "google", SimpleNamespace(genai=genai))
    monkeypatch.setitem(sys.modules, "google.genai", genai)
    example = runpy.run_path(str(EXAMPLES / "gemini-tool-agent" / "main.py"))
    agent = example["ReActAgent"]()

    def reply(parts):
        content = SimpleNamespace(parts=parts)
        return SimpleNamespace(candidates=[SimpleNamespace(content=content)])

    calls = [
        SimpleNamespace(id=None, name="get_current_time", args=None),
        SimpleNamespace(id="a", name="get_weather", args={"city": "Tokyo"}),
        SimpleNamespace(id="b", name="get_weather", args={"city": "London"}),
    ]
    agent._get_completion = Mock(
        side_effect=[
            reply([types.Part(text=None, function_call=call) for call in calls]),
            reply([types.Part(text="done", function_call=None)]),
        ]
    )
    assert agent.run("Use the tools") == "done"
    replies = [part.function_response for part in agent.contents[2].parts]
    assert [r.id for r in replies] == [None, "a", "b"]
    assert replies[0].response["result"]["timezone"] == "UTC"
    assert [r.response["result"]["city"] for r in replies[1:]] == ["Tokyo", "London"]


def test_mistral_accepts_object_and_json_arguments(monkeypatch):
    monkeypatch.setitem(sys.modules, "mistralai.client", Mock())
    example = runpy.run_path(str(EXAMPLES / "mistral-tool-agent" / "main.py"))
    agent = example["ReActAgent"]()

    def reply(calls, content):
        msg = SimpleNamespace(tool_calls=calls, content=content)
        return SimpleNamespace(choices=[SimpleNamespace(message=msg)])

    calls = [
        SimpleNamespace(id=key, function=SimpleNamespace(name="get_weather", arguments=args))
        for key, args in [
            ("object", {"city": "Tokyo"}),
            ("json", '{"city": "London"}'),
            ("invalid", "{"),
        ]
    ]
    agent.client.chat.complete.side_effect = [reply(calls, None), reply([], "done")]
    assert agent.run("Compare cities") == "done"
    replies = {
        msg["tool_call_id"]: json.loads(msg["content"])
        for msg in agent.messages
        if msg["role"] == "tool"
    }
    assert replies["object"]["temp"] == 72
    assert replies["json"]["temp"] == 52
    assert replies["invalid"] == {"error": "Invalid tool arguments"}
