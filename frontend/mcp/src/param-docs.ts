import type { ExposedWriteTool } from "./exposure.js";

/**
 * Descriptions for params the registry leaves bare, by name. Each says where
 * the value comes from, because the model has no other way to find out: an id
 * guessed rather than looked up is the commonest way a read tool call fails. They
 * apply only where the registry has no description of its own.
 */
export const PARAM_DESCRIPTIONS: Readonly<Record<string, string>> = {
  signal_id: "Id of the signal, as listed in the signals of list_findings and get_finding.",
  trace_id: "Id of the trace, as returned by list_traces.",
  session_id: "Id of the session, as returned by list_sessions.",
  finding_id: "Id of the finding, as returned by list_findings.",
  detector_id: "Id of the detector, as returned by list_detectors.",
  alert_id: "Id of the alert rule, as returned by list_alerts.",
  dashboard_id: "Id of the dashboard, as returned by list_dashboards.",
  widget_id: "Id of a widget, as listed in the widgets of get_dashboard.",
  dataset_id: "Id of the dataset, as returned by list_datasets.",
  version_id: "Id of the dataset version, as returned by list_dataset_versions.",
  run_id:
    "Id of the evaluation run, as shown on its page in TraceRoot or reported by the evaluation SDK. There is no tool that lists runs.",
  start_time: "Start of the time window, an ISO 8601 timestamp such as 2026-11-10T00:00:00Z.",
  end_time: "End of the time window, an ISO 8601 timestamp such as 2026-11-10T23:59:59Z.",
  bucket_seconds: "Width of each time bucket in seconds, from 1 to 86400.",
};

/**
 * The writes' bare params, by tool: a name such as `name`, `type` or `status`
 * means something different on each, so these are not shared. Like the ones
 * above, they apply only where the registry has no description of its own.
 */
export const WRITE_PARAM_DESCRIPTIONS: Readonly<
  Record<ExposedWriteTool, Readonly<Record<string, string>>>
> = {
  set_signal_status: {
    status: '"resolved" resolves the signal (give a reason); "open" reopens it.',
  },
  create_detector: {
    name: "The detector's name, unique in the project: a name already taken returns that detector unchanged.",
    template:
      "failure, hallucination, logic, task or safety: that standard detector, whose instructions apply when prompt is left out. Any other value, such as blank, needs a prompt.",
    sample_rate:
      "Percent of completed traces the detector evaluates, from 0 to 100; 25 when left out.",
    enabled: "Whether the detector runs; when left out, it runs unless sample_rate is 0.",
    enable_rca: "Whether each finding also gets a root-cause analysis; on when left out.",
    output_schema:
      "Fields each finding reports, as [{name, type}] with type string, number or boolean. Left out, a standard template's own fields apply when prompt is left out too.",
    detection_source:
      '"system" (TraceRoot\'s models, the default) or "byok" (a provider the workspace configured, named in detection_provider).',
    detection_model:
      "Id of the model that runs the detector; leave it out for the default. An id the workspace cannot use is refused with the ones it can.",
    detection_provider:
      'The workspace\'s model provider; required when detection_source is "byok".',
  },
  create_widget: {
    title: "The widget's title on the dashboard.",
    type: '"query" charts a metric; "trace_feed" lists recent traces. spec must be of the same kind.',
    display_config:
      "Optional display settings, a JSON object stored with the widget; usually left out.",
  },
};
