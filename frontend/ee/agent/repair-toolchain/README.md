# Repair toolchain and harness

The agent runs the TraceRoot repair harness on the host with this toolchain. It is a separate npm project, outside the pnpm workspace, installed with `npm ci` from its own `package-lock.json`. The host runner looks for it at `/app/repair-toolchain` unless it is given another folder (`DEFAULT_TOOLCHAIN_DIR` in `src/repair/harness-allowlist.ts`).

| Package                   | Version |
| ------------------------- | ------- |
| `traceroot-cli`           | 0.10.0  |
| `@traceroot-ai/traceroot` | 0.8.3   |
| `tsx`                     | 4.21.0  |

The versions are exact, and `src/repair/harness-allowlist.ts` checks them before every run. Changing one is a recipe-version change: repositories re-pin and regenerate their reviewed baseline.

## Harness versions

`harness/repair-harness-v<N>.eval.ts` is immutable once released. A change is a new version with a new file and SHA-256, added to `HARNESS_ALLOWLIST` in `src/repair/harness-allowlist.ts`. The digest is taken over the committed (git blob) bytes.

| Version | File                                | SHA-256                                                            |
| ------- | ----------------------------------- | ------------------------------------------------------------------ |
| 1       | `harness/repair-harness-v1.eval.ts` | `4e7ae504ade063ad40973987ba25fb023407b8deeac5f237419b1d3575acaea2` |

### Canonical download

Each version is published as a raw file at a release tag of this repository, `repair-harness-v<N>`:

```sh
curl -fsSLo repair-harness-v1.eval.ts \
  https://raw.githubusercontent.com/traceroot-ai/traceroot/repair-harness-v1/frontend/ee/agent/repair-toolchain/harness/repair-harness-v1.eval.ts
echo "4e7ae504ade063ad40973987ba25fb023407b8deeac5f237419b1d3575acaea2  repair-harness-v1.eval.ts" | sha256sum -c -
```

Commit the file byte-for-byte. TraceRoot refuses a copy whose digest is not on the allowlist.

## Modes

The harness has no default transport. `TRACEROOT_REPAIR_MODE` must be set:

- `local` runs the adapter as `node <TRACEROOT_REPAIR_ENTRY> <input-file>` (customer CI).
- `bridge` hands each case to the TraceRoot host through request and response files in `TRACEROOT_REPAIR_BRIDGE_DIR`. It never falls back to `local`.

`TRACEROOT_REPAIR_CASES` names the JSONL cases file (`{"id", "input", "expected"}` per line). Only `input` reaches the adapter.

## Host runs

The host runs `node node_modules/traceroot-cli/bin/traceroot.mjs evals run <harness> --json` with:

- no `--upload`;
- a fresh working folder holding only the cases file;
- `TSX_TSCONFIG_PATH` set to `tsconfig.harness.json`;
- an explicit, minimal environment.
