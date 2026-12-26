/**
 * What the server tells an assistant when it connects. Short, because it is
 * read on every connection: what this is, what a call can and cannot see, and
 * the habits that avoid the common failures. Some clients never show it to the
 * model, so the same essentials live in the tool descriptions too.
 *
 * A connection the user let make changes is told so, with the writes it has;
 * every other connection is told how the user would allow changes, unless the
 * server has sign-in off.
 */
const instructions = (scope: string) =>
  [
    "TraceRoot records what AI agents do: traces (one run), their spans, sessions, findings raised by detectors, alerts, dashboards, datasets and evaluation runs.",
    scope,
    "submit_feedback sends feedback to the TraceRoot team when the user asks to send it; you may suggest it when a tool got in your way, but send nothing without the user's go-ahead. For a public GitHub issue it returns a prefilled link the user submits themselves. Then carry on with the task.",
    "Look ids up instead of guessing them: use the list_* tools (list_traces, list_sessions, list_findings, list_detectors, list_alerts, list_dashboards, list_datasets) to find an id, then the get_* tool for detail.",
    "Time windows are ISO 8601 timestamps. Most list tools return at most limit items, newest first, with no next page: to reach other items, narrow the filters or the time window rather than raising limit. Only list_alerts (page) and list_datasets and list_dataset_versions (cursor) page.",
    "get_trace returns a trace's structure by default and leaves out the trace-level input, output and metadata, which can be large; ask for them through its fields argument only when needed.",
    "run_sql answers a question the other tools do not, with a read-only query: call get_sql_schema first to see the tables and columns.",
    'A result over the size limit is shortened but stays JSON: a cut value ends in "…[truncated N chars]", _truncated counts dropped list items by path, and _hint says how to ask for less. Credentials found in trace data are replaced with [REDACTED] and named in _redactedKeys.',
    "If a call is refused with an authentication error, the user's connection was revoked or their key is wrong; ask them to reconnect rather than retrying.",
  ].join("\n");

/** How the user lets a connection make changes; a read-only one is told it. */
const HOW_TO_ALLOW_CHANGES =
  'reconnect, signing in with "Allow changes" turned on (a viewer first needs the member role from a workspace admin)';

const READ_ONLY_SCOPE =
  "These tools read one project's data, the project the connection was granted for, and they cannot change anything. There is no project argument.";

/**
 * For a connection that cannot make changes, on a server that offers sign-in:
 * an API key, or a sign-in without "Allow changes". Sign-in shows that switch
 * now that the server asks assistants for write access, so it is told how to
 * turn it on.
 */
export const SERVER_INSTRUCTIONS = instructions(
  `${READ_ONLY_SCOPE} To make changes, the user must ${HOW_TO_ALLOW_CHANGES}.`,
);

/**
 * For a server with sign-in off, which serves API keys only: a key never makes
 * changes and there is no sign-in to allow them, so it says nothing about how.
 */
export const KEY_ONLY_SERVER_INSTRUCTIONS = instructions(READ_ONLY_SCOPE);

/** For a connection the user let make changes in its project. */
export const WRITE_SERVER_INSTRUCTIONS = instructions(
  "These tools read one project's data, the project the connection was granted for, and set_signal_status, create_detector and create_widget change it. There is no project argument. Before a change, tell the user what it will do and wait for their yes. Nothing can be deleted.",
);

/**
 * How the backend's refusal of a write from a read-only connection begins:
 * the connection lost "Allow changes" after the tools were listed.
 */
export const READ_ONLY_REFUSAL = "This connection is read-only.";

/** What the server adds to that refusal, so the model asks the user instead of retrying. */
export const REFUSED_WRITE_GUIDANCE = `Ask the user to ${HOW_TO_ALLOW_CHANGES}, and do not retry the change until they have.`;
