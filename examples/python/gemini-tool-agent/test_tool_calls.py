"""Exercise Gemini's manual tool loop without contacting the provider."""

import os
from unittest import TestCase
from unittest.mock import patch

from google.genai import types

with patch.dict(os.environ, TRACEROOT_API_KEY="", TRACEROOT_ENABLED="false"):
    import main


def response(*parts):
    content = types.Content(role="model", parts=parts)
    return types.GenerateContentResponse(candidates=[types.Candidate(content=content)])


class ToolCallTests(TestCase):
    def run_calls(self, *calls):
        with patch.object(main.genai, "Client"):
            agent = main.ReActAgent()
        replies = [
            response(*(types.Part(function_call=call) for call in calls)),
            response(types.Part(text="done")),
        ]
        with patch.object(agent, "_get_completion", side_effect=replies):
            self.assertEqual(agent.run("Use the tools"), "done")
        return [part.function_response for part in agent.contents[2].parts]

    def test_no_arguments(self):
        (reply,) = self.run_calls(types.FunctionCall(name="get_current_time"))
        self.assertEqual(reply.response["result"]["timezone"], "UTC")
        self.assertIsNone(reply.id)

    def test_parallel_calls_keep_their_ids(self):
        replies = self.run_calls(
            types.FunctionCall(id="a", name="get_weather", args={"city": "Tokyo"}),
            types.FunctionCall(id="b", name="get_weather", args={"city": "London"}),
        )
        self.assertEqual(
            {reply.id: reply.response["result"]["city"] for reply in replies},
            {"a": "Tokyo", "b": "London"},
        )
