"""
Pipecat Voice Agent - traceroot Observability

A voice agent built with Pipecat (speech-to-text -> LLM -> text-to-speech) that can
transfer a caller to a department. Pipecat is instrumented with the OpenInference
Pipecat instrumentor, and its spans are exported by traceroot.initialize().

The caller is simulated, so no microphone or phone account is needed: the caller's
line is synthesized once with OpenAI text-to-speech and streamed into the pipeline
as audio, exactly where a real transport would deliver it.

Env vars required: OPENAI_API_KEY, TRACEROOT_API_KEY

Run:
    pip install -r requirements.txt
    python main.py
"""

import asyncio
import logging
import os
import sys

from dotenv import find_dotenv, load_dotenv

dotenv_path = find_dotenv()
if dotenv_path:
    load_dotenv(dotenv_path)
else:
    print("No .env file found (find_dotenv returned None).\nUsing process environment variables.")

from loguru import logger as pipecat_logger
from openai import AsyncOpenAI, AuthenticationError
from openinference.instrumentation.pipecat import PipecatInstrumentor
from opentelemetry import trace
from pipecat.adapters.llm.schemas.function_schema import FunctionSchema
from pipecat.adapters.llm.schemas.tools_schema import ToolsSchema
from pipecat.frames.frames import (
    EndFrame,
    Frame,
    TTSStoppedFrame,
    TTSTextFrame,
    UserAudioRawFrame,
    VADUserStartedSpeakingFrame,
    VADUserStoppedSpeakingFrame,
)
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.worker import PipelineParams, PipelineWorker
from pipecat.processors.aggregators.llm_context import LLMContext
from pipecat.processors.aggregators.llm_response_universal import LLMContextAggregatorPair
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor
from pipecat.services.openai.llm import OpenAILLMService
from pipecat.services.openai.stt import OpenAISTTService
from pipecat.services.openai.tts import OpenAITTSService
from pipecat.workers.runner import WorkerRunner

import traceroot
from traceroot import using_attributes

traceroot.initialize()
PipecatInstrumentor().instrument(tracer_provider=trace.get_tracer_provider())

# Pipecat logs every frame at DEBUG. Keep the console to warnings and the example's own output.
# The one warning filtered out is about voice activity detection, which this example skips on
# purpose: the speech start and stop signals are sent by hand because the caller is simulated.
pipecat_logger.remove()
pipecat_logger.add(
    sys.stderr, level="WARNING", filter=lambda record: "VAD stop_secs" not in record["message"]
)
logging.basicConfig(level=logging.WARNING)
logging.getLogger("openinference.instrumentation.pipecat").setLevel(logging.WARNING)
logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Settings
# ---------------------------------------------------------------------------

LLM_MODEL = "gpt-4o-mini"
SAMPLE_RATE = 24000  # Hz, 16-bit mono PCM
CHUNK_BYTES = 960  # 20 ms of audio at 24 kHz
SILENCE_CHUNKS = 30  # 600 ms of trailing silence so speech-to-text sees the end of the line
CALL_TIMEOUT_SECS = 60

CALLER_LINE = "Hi, I have a question about my invoice. Please transfer me to billing."

SYSTEM_PROMPT = (
    "You are a phone agent for a software company. When the caller asks to speak to a "
    "department, call transfer_call, then confirm the transfer in one short sentence."
)

# ---------------------------------------------------------------------------
# Tool
# ---------------------------------------------------------------------------

TRANSFER_SCHEMA = FunctionSchema(
    name="transfer_call",
    description="Transfer the caller to a department",
    properties={
        "department": {
            "type": "string",
            "enum": ["billing", "support", "sales"],
            "description": "Department to transfer the caller to",
        }
    },
    required=["department"],
)


async def transfer_call(params):
    """Pretend to connect the caller to a human in the requested department."""
    department = params.arguments.get("department", "support")
    print(f"Tool:   transfer_call(department={department!r})")
    await params.result_callback({"status": "transferred", "department": department})


# ---------------------------------------------------------------------------
# Pipeline
# ---------------------------------------------------------------------------


class CallMonitor(FrameProcessor):
    """Prints the agent's reply and hangs up once the agent has finished speaking."""

    def __init__(self):
        super().__init__()
        self.worker: PipelineWorker | None = None  # set once the worker exists
        self._reply: list[str] = []

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        await self.push_frame(frame, direction)
        if isinstance(frame, TTSTextFrame):
            self._reply.append(frame.text.strip())
        elif isinstance(frame, TTSStoppedFrame):
            print(f"Agent:  {' '.join(self._reply)}")
            if self.worker is not None:
                await self.worker.queue_frame(EndFrame())


async def synthesize_caller_audio(text: str) -> bytes:
    """Turn the caller's line into raw 24 kHz PCM, standing in for a microphone."""
    client = AsyncOpenAI(api_key=os.environ["OPENAI_API_KEY"])
    response = await client.audio.speech.create(
        model="gpt-4o-mini-tts", voice="alloy", input=text, response_format="pcm"
    )
    return response.content


def caller_frames(pcm: bytes) -> list[Frame]:
    """The frames a real transport would produce while the caller speaks."""

    def chunk(data: bytes) -> UserAudioRawFrame:
        return UserAudioRawFrame(
            audio=data, sample_rate=SAMPLE_RATE, num_channels=1, user_id="caller"
        )

    frames: list[Frame] = [VADUserStartedSpeakingFrame()]
    frames += [chunk(pcm[i : i + CHUNK_BYTES]) for i in range(0, len(pcm), CHUNK_BYTES)]
    frames += [chunk(b"\x00" * CHUNK_BYTES) for _ in range(SILENCE_CHUNKS)]
    frames.append(VADUserStoppedSpeakingFrame())
    return frames


async def run_call(caller_line: str = CALLER_LINE) -> None:
    api_key = os.environ["OPENAI_API_KEY"]
    pcm = await synthesize_caller_audio(caller_line)

    stt = OpenAISTTService(api_key=api_key)
    llm = OpenAILLMService(
        api_key=api_key,
        settings=OpenAILLMService.Settings(model=LLM_MODEL, system_instruction=SYSTEM_PROMPT),
    )
    tts = OpenAITTSService(api_key=api_key)
    llm.register_function("transfer_call", transfer_call)

    context = LLMContext(tools=ToolsSchema(standard_tools=[TRANSFER_SCHEMA]))
    aggregators = LLMContextAggregatorPair(context)

    monitor = CallMonitor()
    pipeline = Pipeline([stt, aggregators.user(), llm, tts, monitor, aggregators.assistant()])
    worker = PipelineWorker(pipeline, params=PipelineParams(audio_in_sample_rate=SAMPLE_RATE))
    monitor.worker = worker

    await worker.queue_frames(caller_frames(pcm))
    runner = WorkerRunner(handle_sigint=False)
    await runner.add_workers(worker)
    try:
        await asyncio.wait_for(runner.run(), timeout=CALL_TIMEOUT_SECS)
    except TimeoutError:
        logger.error("The call did not finish within %s seconds", CALL_TIMEOUT_SECS)
        await worker.cancel()
        sys.exit(1)


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

if __name__ == "__main__":
    missing = [k for k in ("OPENAI_API_KEY", "TRACEROOT_API_KEY") if not os.environ.get(k)]
    if missing:
        sys.exit(f"Missing environment variable(s): {', '.join(missing)}. See .env.example.")

    print(f"Caller: {CALLER_LINE}")
    try:
        with using_attributes(user_id="example-caller", session_id="pipecat-voice-session"):
            asyncio.run(run_call())
    except AuthenticationError:
        sys.exit("OpenAI rejected OPENAI_API_KEY. Check the key in your .env file.")
    finally:
        traceroot.flush()
