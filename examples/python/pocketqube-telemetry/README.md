# PocketQube Telemetry Lab

A small TraceRoot onboarding example based on the [PocketQube Telemetry Lab](https://pocketqube-telemetry-lab.vercel.app/).
A simulated ground-station agent calls a 97-second-old packet healthy
because it checks signal strength but ignores freshness. Compare its trace
with a classifier that treats stale packets and missing timestamps as unknown.

The replay uses five synthetic fixtures. It does not use a radio, flight
telemetry, a model API, or private project data. The thresholds are illustrative.

## Run locally

Use Python 3.10 or later. No dependencies, credentials, or network access are
needed for the local replay.

```bash
cd examples/python/pocketqube-telemetry
python replay.py
python replay.py --trace-json /tmp/pocketqube-traces.json
python -m unittest -v
```

Expected result: **3/5 baseline, 5/5 fixed**, with 10 runs and 30 child spans.
Stale and missing-timestamp packets account for both baseline failures. The
60-second boundary is accepted (only ages above the limit are rejected).

## Send the same replay to TraceRoot (optional)

Trace export requires Python 3.11 or later for the pinned TraceRoot SDK.
Install the SDK in a virtual environment. Set `TRACEROOT_API_KEY` in your shell
with a key from your own TraceRoot project. For self-hosted TraceRoot, also set
`TRACEROOT_HOST_URL` to your instance. Do not put the key in this folder or
commit it.

```bash
python -m pip install -r requirements.txt
python replay.py --export
```

Only `--export` sends data to TraceRoot. It instruments the same calls
shown in the local JSON; the terminal counts refer to the local traces, not
an acknowledgment from the server. In the dashboard, filter to
`ground_station_agent`, then compare the `stale` baseline and fixed runs by
their inputs:

```text
ground_station_agent                  case=stale
├─ read_latest_packet                 age_s=97, snr_db=17
├─ classify_link                      baseline: healthy (snr_only)
│                                     fixed:    unknown (stale_packet)
└─ format_response                    emits the final verdict
```

Look at `read_latest_packet` first: the data needed to avoid the false healthy
verdict is already available. Then open `classify_link`: the change belongs
there, not in the response formatter.
