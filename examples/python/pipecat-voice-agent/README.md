# Pipecat Voice Agent

Voice agent built with [Pipecat](https://github.com/pipecat-ai/pipecat) (speech-to-text → LLM → text-to-speech) with a call-transfer tool, instrumented with [traceroot](https://traceroot.ai) through the OpenInference Pipecat instrumentor.

## Setup

```bash
cp .env.example .env  # fill in your API keys
pip install -r requirements.txt
```

You need a TraceRoot API key and an OpenAI API key. OpenAI provides all three services (speech-to-text, LLM and text-to-speech), so no other account is required.

## Usage

```bash
python main.py
```

No microphone or phone account is needed. The caller is simulated: the caller's line is synthesized once with OpenAI text-to-speech and streamed into the pipeline as audio, where a real transport (Daily, Twilio, WebRTC) would deliver it.

## What it does

Runs one short call:

1. The simulated caller asks to be transferred to billing.
2. Speech-to-text transcribes the audio.
3. The LLM calls the `transfer_call` tool with `department="billing"`.
4. The agent confirms the transfer and text-to-speech speaks it.

Each run makes 5 short OpenAI requests.

## What you see in traceroot

One trace for the call, with these spans:

| Span | Shows |
| --- | --- |
| `pipecat.conversation.turn` | The turn, with the caller's transcript as input |
| `pipecat.stt` | The speech-to-text transcript |
| `pipecat.llm` | Each LLM request. The first one only picks the tool, so it has no text output. |
| `pipecat.tool.transfer_call` | The tool arguments and result |
| `pipecat.tts` | The text that was spoken |

The span names and types come from the OpenInference instrumentor, so the speech-to-text and text-to-speech spans appear with the LLM span type.

## Notes

- Set `TRACEROOT_GIT_REPO` and `TRACEROOT_GIT_REF` to silence the git context warning. See the [git context docs](https://docs.traceroot.ai/tracing/git-context).
- The speech-start and speech-stop signals are sent by hand because the audio is simulated. With a real microphone, use Pipecat's voice activity detection instead.
