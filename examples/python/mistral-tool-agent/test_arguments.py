"""Check both argument formats accepted by the Mistral SDK."""

import json
import os
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import patch

from mistralai.client.models import AssistantMessage, FunctionCall, ToolCall

with patch.dict(os.environ, TRACEROOT_API_KEY="", TRACEROOT_ENABLED="false"):
    import main


def completion(**kwargs):
    return SimpleNamespace(choices=[SimpleNamespace(message=AssistantMessage(**kwargs))])


class ToolArgumentTests(TestCase):
    def test_mixed_calls(self):
        calls = [
            ToolCall(id=key, function=FunctionCall(name="get_weather", arguments=args))
            for key, args in [
                ("object", {"city": "Tokyo"}),
                ("json", '{"city": "London"}'),
                ("invalid", "{"),
            ]
        ]
        with patch.object(main, "Mistral"):
            agent = main.ReActAgent()
            agent.client.chat.complete.side_effect = [
                completion(tool_calls=calls),
                completion(content="done"),
            ]
            self.assertEqual(agent.run("Compare cities"), "done")

        replies = {
            msg["tool_call_id"]: json.loads(msg["content"])
            for msg in agent.messages
            if msg["role"] == "tool"
        }
        self.assertEqual(replies["object"]["temp"], 72)
        self.assertEqual(replies["json"]["temp"], 52)
        self.assertEqual(replies["invalid"], {"error": "Invalid tool arguments"})
