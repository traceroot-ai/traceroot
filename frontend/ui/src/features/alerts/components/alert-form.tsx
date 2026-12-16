"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { AlertChannelLoadState, AlertChannelFields, channelProblem } from "./alert-channels";
import {
  defaultAlertChannels,
  firstAlertChannelsKey,
  useAlertChannelOptions,
  type AlertChannelOptions,
} from "../hooks/use-alert-channel-options";
import type { AlertChannels } from "../channel-schema";
import { Button } from "@/components/ui/button";
import { useListReturnHref } from "@/lib/hooks/use-list-return";
import { DEFAULT_ALERT_WINDOW, type AlertWindow } from "@traceroot/core";
import {
  DEFAULT_ALERT_NO_DATA_MODE,
  DEFAULT_ALERT_RENOTIFY,
  DEFAULT_ALERT_VIEW,
  alertThresholdProblem,
  getMeasure,
  isCompleteAlertFilter,
  type AlertAggregation,
  type AlertFilter,
  type AlertNoDataMode,
  type AlertOperator,
  type AlertRenotify,
  type AlertView,
} from "../rule-model";
import { buildPreviewSpec, nextAggregationForMeasure, parseThreshold } from "../preview";
import { isAtAlertCapacity } from "../capacity";
import { useAlertCapacity, useCreateAlert, useUpdateAlert } from "../hooks/use-alerts";
import { AlertPreview } from "./alert-preview";
import { AlertsCapacityNotice } from "./alerts-capacity-notice";
import { ConditionSection } from "./condition-section";
import { NotificationsSection } from "./notifications-section";
import { ScopeSection } from "./scope-section";

interface AlertFormProps {
  projectId: string;
  /** Present in edit mode; the rule the submit PATCHes. */
  alertId?: string;
  initialDraft?: AlertDraft;
  initialChannels?: AlertChannels;
  /** Edit mode only: the stored rule has an alert open that a rule change would close. */
  hasOpenPage?: boolean;
}

// The draft rule the form edits. `view` is carried but never rendered: only
// SPANS exists. Threshold stays the raw input string, parsed on use.
export interface AlertDraft {
  view: AlertView;
  measureId: string;
  aggregation: AlertAggregation;
  filters: AlertFilter[];
  operator: AlertOperator;
  threshold: string;
  window: AlertWindow;
  noDataMode: AlertNoDataMode;
  renotify: AlertRenotify;
  name: string;
}

const INITIAL_DRAFT: AlertDraft = {
  view: DEFAULT_ALERT_VIEW,
  measureId: "count",
  aggregation: "count",
  filters: [],
  operator: ">",
  threshold: "",
  window: DEFAULT_ALERT_WINDOW,
  noDataMode: DEFAULT_ALERT_NO_DATA_MODE,
  renotify: DEFAULT_ALERT_RENOTIFY,
  name: "",
};

/**
 * The alert form: configuration column on the left, live preview on the right,
 * following the widget builder's split. Serves both create and edit; the edit
 * route seeds `initialDraft` from the loaded rule, so the first render already
 * previews the right metric.
 */
export function AlertForm(props: AlertFormProps) {
  const { data, isError, refetch } = useAlertChannelOptions(props.projectId);
  if (!data) return <AlertChannelLoadState retry={isError ? () => void refetch() : undefined} />;
  if ("readOnly" in data) {
    if (props.alertId) return <AlertEditor key={props.alertId} {...props} />;
    return (
      <p className="p-4 text-[13px] text-muted-foreground">
        You need write access to create an alert.
      </p>
    );
  }
  return (
    <AlertEditor
      key={`${data.userId}:${props.projectId}:${props.alertId ?? "new"}`}
      {...props}
      channelOptions={data}
    />
  );
}

function AlertEditor({
  projectId,
  alertId,
  initialDraft,
  initialChannels,
  hasOpenPage,
  channelOptions,
}: AlertFormProps & { channelOptions?: AlertChannelOptions }) {
  const client = useQueryClient();
  const userId = channelOptions?.userId;
  // Until the user edits the destinations, show the latest server value, including changes from other tabs.
  const [channelDraft, setChannelDraft] = useState<AlertChannels | undefined>(() =>
    !alertId && userId ? client.getQueryData(firstAlertChannelsKey(projectId, userId)) : undefined,
  );
  const savedChannels =
    initialChannels ??
    (!alertId && channelOptions
      ? defaultAlertChannels(channelOptions)
      : { slack: true, email: null });
  const channels = channelDraft ?? savedChannels;
  useEffect(() => {
    if (!alertId && userId)
      client.removeQueries({ queryKey: firstAlertChannelsKey(projectId, userId), exact: true });
  }, [client, projectId, userId, alertId]);
  const router = useRouter();
  const listHref = useListReturnHref(`alerts:${projectId}`, `/projects/${projectId}/alerts`);
  const [draft, setDraft] = useState<AlertDraft>(initialDraft ?? INITIAL_DRAFT);
  const createAlert = useCreateAlert(projectId);
  const updateAlert = useUpdateAlert(projectId);
  const { data: capacity } = useAlertCapacity(projectId);
  const isEdit = alertId !== undefined;
  // Only the create path spends a slot; a full project must still be able to
  // save edits to the rules already in it.
  const isBlockedByCapacity = !isEdit && isAtAlertCapacity(capacity);

  const handleMeasureChange = (measureId: string) => {
    const measure = getMeasure(draft.view, measureId);
    if (!measure) return;
    setDraft((d) => ({
      ...d,
      measureId,
      aggregation: nextAggregationForMeasure(d.view, measure, d.aggregation),
    }));
  };

  // Parsed, not coerced: Number("") is 0, and 0 is a threshold the schema
  // accepts, so a blank input would silently save a rule that fires above zero.
  const threshold = parseThreshold(draft.threshold);
  // The write service's own check, so the form holds back what the API would
  // refuse and says why instead of answering with a failed save. Like the
  // service, an edit is judged only when it changes the loaded condition, so a
  // rule saved before this check can still be renamed.
  const measure = getMeasure(draft.view, draft.measureId);
  const changesCondition =
    !isEdit ||
    initialDraft === undefined ||
    draft.view !== initialDraft.view ||
    draft.measureId !== initialDraft.measureId ||
    draft.operator !== initialDraft.operator ||
    threshold !== parseThreshold(initialDraft.threshold);
  const thresholdProblem =
    threshold === null || measure === undefined || !changesCondition
      ? null
      : alertThresholdProblem(measure, draft.operator, threshold);
  const isNameValid = draft.name.trim() !== "";
  // The same predicate the preview panel reports unavailable through, and the
  // one the API gates on.
  const isDraftEvaluable =
    buildPreviewSpec(draft.view, draft.measureId, draft.aggregation, draft.filters) !== null;
  const isPending = createAlert.isPending || updateAlert.isPending;
  const submitError = createAlert.error ?? updateAlert.error;
  const channelsChanged =
    !isEdit || channels.email !== savedChannels.email || channels.slack !== savedChannels.slack;
  const canSubmit =
    !!channelOptions &&
    (!channelsChanged || !channelProblem(channels, channelOptions)) &&
    threshold !== null &&
    thresholdProblem === null &&
    isNameValid &&
    isDraftEvaluable &&
    !isPending &&
    !isBlockedByCapacity;

  const handleSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!canSubmit || threshold === null) return;
    const input = {
      ...(channelsChanged && { channels }),
      name: draft.name,
      view: draft.view,
      measure: draft.measureId,
      aggregation: draft.aggregation,
      // Half-filled rows are dropped rather than sent: the schema takes a
      // metadata row with no key, but the engine needs one, so it would
      // store cleanly and then fail on every evaluation.
      filters: draft.filters.filter(isCompleteAlertFilter).map((f) => {
        // Key trimmed exactly as the preview trims it, or the chart and the
        // saved rule would filter on different keys.
        const key = f.key?.trim() || undefined;
        return key === undefined
          ? { field: f.field, op: f.op, value: f.value }
          : { field: f.field, key, op: f.op, value: f.value };
      }),
      window: draft.window,
      thresholdOperator: draft.operator,
      threshold,
      renotify: draft.renotify,
      noDataMode: draft.noDataMode,
    };
    // Both saves return to the list page the user came from. A created rule is
    // no exception: the list is oldest-first, so a new rule lands on the last
    // page. Resetting to the first page would not reliably show it either, and
    // would lose the user's place.
    const options = { onSuccess: () => router.push(listHref) };
    // The whole rule goes on every edit, not a diff: the route's change
    // detection compares values, so unchanged fields stay unchanged. The
    // threshold check judges the submitted rule, not the change.
    if (alertId !== undefined) updateAlert.mutate({ alertId, input }, options);
    else createAlert.mutate(input, options);
  };

  return (
    <div className="flex flex-col gap-4 p-4 lg:h-full lg:flex-row lg:overflow-hidden">
      <form
        onSubmit={handleSubmit}
        className="flex flex-col lg:w-1/3 lg:min-w-[340px] lg:max-w-[420px]"
      >
        {/* On wide viewports the sections scroll inside this wrapper so the
            action bar stays in reach. `min-h-0` is what lets a flex child
            shrink to scroll. */}
        <fieldset
          disabled={!channelOptions}
          className="flex min-w-0 flex-col gap-3 lg:min-h-0 lg:flex-1 lg:overflow-y-auto"
        >
          {/* In the order the rule reads: which spans, what is computed and
              compared over them, then when and whom it tells. */}
          <ScopeSection
            projectId={projectId}
            filters={draft.filters}
            onFiltersChange={(filters) => setDraft((d) => ({ ...d, filters }))}
          />

          <ConditionSection
            view={draft.view}
            measureId={draft.measureId}
            aggregation={draft.aggregation}
            operator={draft.operator}
            threshold={draft.threshold}
            thresholdProblem={thresholdProblem}
            window={draft.window}
            onMeasureChange={handleMeasureChange}
            onAggregationChange={(aggregation) => setDraft((d) => ({ ...d, aggregation }))}
            onOperatorChange={(operator) => setDraft((d) => ({ ...d, operator }))}
            onThresholdChange={(threshold) => setDraft((d) => ({ ...d, threshold }))}
            onWindowChange={(window) => setDraft((d) => ({ ...d, window }))}
          />

          <NotificationsSection
            noDataMode={draft.noDataMode}
            renotify={draft.renotify}
            name={draft.name}
            onNoDataModeChange={(noDataMode) => setDraft((d) => ({ ...d, noDataMode }))}
            onRenotifyChange={(renotify) => setDraft((d) => ({ ...d, renotify }))}
            onNameChange={(name) => setDraft((d) => ({ ...d, name }))}
          >
            {channelOptions ? (
              <AlertChannelFields
                value={channels}
                options={channelOptions}
                onChange={(next) =>
                  setChannelDraft(
                    next.slack === savedChannels.slack && next.email === savedChannels.email
                      ? undefined
                      : next,
                  )
                }
              />
            ) : (
              <p className="text-[13px]">
                {initialChannels
                  ? [initialChannels.slack && "Slack", initialChannels.email]
                      .filter(Boolean)
                      .join(" · ")
                  : "Delivery settings are private."}
              </p>
            )}
          </NotificationsSection>
        </fieldset>

        {channelOptions && (
          <div className="shrink-0 border-t border-border bg-background pt-3">
            <div className="flex items-center justify-end gap-2">
              {!isEdit && (
                <AlertsCapacityNotice
                  capacity={capacity}
                  className="mr-auto text-muted-foreground"
                />
              )}
              {submitError && (
                <p className="mr-auto text-[12px] text-destructive">{submitError.message}</p>
              )}
              {/* A hint, not a gate: the save stays one click, and a rename closes nothing. */}
              {isEdit && hasOpenPage && !submitError && (
                <p className="mr-auto text-[12px] text-muted-foreground">
                  This alert is open. Saving a change to its conditions will send a closure
                  notification to its previous recipients.
                </p>
              )}
              <Button type="button" variant="outline" onClick={() => router.push(listHref)}>
                Cancel
              </Button>
              <Button type="submit" disabled={!canSubmit}>
                {isEdit ? "Save alert" : "Create alert"}
              </Button>
            </div>
          </div>
        )}
      </form>

      <AlertPreview
        projectId={projectId}
        view={draft.view}
        measureId={draft.measureId}
        aggregation={draft.aggregation}
        filters={draft.filters}
        operator={draft.operator}
        threshold={draft.threshold}
        window={draft.window}
      />
    </div>
  );
}
