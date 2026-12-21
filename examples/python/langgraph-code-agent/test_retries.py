"""Run with python -m unittest test_retries in the example environment."""

from unittest import TestCase
from unittest.mock import patch

import agent
from langchain_core.messages import AIMessage
from langchain_core.runnables import RunnableLambda


class RetryTests(TestCase):
    def test_execution_retries(self):
        for outcomes in ([True], [False, True], [False, False, True], [False] * 3):
            with self.subTest(outcomes=outcomes):
                self.check_attempts(outcomes)

    def check_attempts(self, outcomes):
        results = iter(outcomes)

        def execute(state):
            return {"execution_result": {"success": next(results)}}

        def summarize(prompt):
            return AIMessage(content=prompt.messages[-1].content)

        with (
            patch.object(agent, "plan_node", lambda state: {"is_coding": True}),
            patch.object(agent, "code_node", lambda state: {"code": ""}),
            patch.object(agent, "execute_node", execute),
            patch.object(agent, "ChatOpenAI", return_value=RunnableLambda(summarize)),
        ):
            response = agent.process_query("Print a greeting")

        self.assertIn(f"Retry #{len(outcomes) - 1}", response)
        self.assertIn(f"Success: {outcomes[-1]}", response)
