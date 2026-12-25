"use client";

import { useId, useRef, useState } from "react";
import { ImpersonationError } from "@/lib/api/errors";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Plus, Loader2, CheckCircle2, XCircle, ArrowUpRight, X } from "lucide-react";
import { ProviderIcon } from "@/components/icons/provider-icons";
import { Button } from "@/components/ui/button";
import { AddButton } from "@/components/ui/add-button";
import { DeleteIconButton } from "@/components/ui/delete-button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  ADAPTER_CONFIG,
  ADAPTER_AVAILABLE_PROTOCOLS,
  ADAPTER_DEFAULT_BASE_URL,
  ADAPTER_MODELS,
  defaultAdapterModel,
  defaultApiProtocol,
} from "@traceroot/core";
import type { LLMAdapter } from "@traceroot/core";
import {
  getModelProviders,
  createModelProvider,
  updateModelProvider,
  deleteModelProvider,
  testModelProvider,
  type ModelProviderResponse,
} from "@/lib/api";

function urlHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/**
 * The curated model list to offer for an adapter, or null for a free-text model ID.
 * A Base URL on another host than the adapter's default points at a server (Ollama,
 * vLLM, a proxy) whose model IDs the catalog can't know, so it is treated like the
 * pass-through adapters. The same host with another path (e.g. Google's /v1beta)
 * keeps the catalog.
 */
export function curatedModelsFor(adapter: string, baseUrl: string) {
  const custom = baseUrl.trim();
  const fallback = ADAPTER_DEFAULT_BASE_URL[adapter] ?? "";
  if (custom && urlHost(custom) !== urlHost(fallback)) return null;
  return ADAPTER_MODELS[adapter as LLMAdapter] ?? null;
}

interface ModelProvidersTabProps {
  workspaceId: string;
}

export function getBaseUrlPayload(
  baseUrl: string,
  isEditMode: boolean,
): { baseUrl?: string | null } {
  const trimmedBaseUrl = baseUrl.trim();

  if (trimmedBaseUrl) return { baseUrl: trimmedBaseUrl };
  if (isEditMode) return { baseUrl: null };
  return {};
}

export function ModelProvidersTab({ workspaceId }: ModelProvidersTabProps) {
  const queryClient = useQueryClient();
  const formId = useId();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editProvider, setEditProvider] = useState<ModelProviderResponse | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ModelProviderResponse | null>(null);

  // Form state
  const [adapter, setAdapter] = useState("");
  const [providerName, setProviderName] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [customModels, setCustomModels] = useState<string[]>([]);
  const [testResult, setTestResult] = useState<{
    success: boolean;
    error?: string;
    detail?: string;
  } | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  // Per-model API protocol overrides: modelId -> protocol
  const [modelProtocols, setModelProtocols] = useState<Record<string, string>>({});
  // Bedrock-specific
  const [awsAccessKeyId, setAwsAccessKeyId] = useState("");
  const [awsSecretAccessKey, setAwsSecretAccessKey] = useState("");
  const [awsRegion, setAwsRegion] = useState("us-east-1");
  const [useDefaultCredentials, setUseDefaultCredentials] = useState(false);
  // Generation counter so editing inputs or closing the dialog invalidates any
  // in-flight connection probe and prevents it from writing a stale result.
  const probeGenRef = useRef(0);

  function clearTestResult() {
    probeGenRef.current += 1;
    setTestResult(null);
  }

  const { data, isLoading } = useQuery({
    queryKey: ["model-providers", workspaceId],
    queryFn: () => getModelProviders(workspaceId),
  });

  const createMutation = useMutation({
    mutationFn: (input: Parameters<typeof createModelProvider>[1]) =>
      createModelProvider(workspaceId, input),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["model-providers", workspaceId] });
      queryClient.invalidateQueries({ queryKey: ["llm-models", workspaceId] });
      closeDialog();
    },
    onError: (err) => setSaveError(err instanceof Error ? err.message : "Failed to save"),
  });

  const updateMutation = useMutation({
    mutationFn: ({ id, ...input }: { id: string } & Parameters<typeof updateModelProvider>[2]) =>
      updateModelProvider(workspaceId, id, input),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["model-providers", workspaceId] });
      queryClient.invalidateQueries({ queryKey: ["llm-models", workspaceId] });
      closeDialog();
    },
    onError: (err) => setSaveError(err instanceof Error ? err.message : "Failed to save"),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteModelProvider(workspaceId, id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["model-providers", workspaceId] });
      queryClient.invalidateQueries({ queryKey: ["llm-models", workspaceId] });
      setDeleteTarget(null);
    },
  });

  const testMutation = useMutation({
    mutationFn: (input: Parameters<typeof testModelProvider>[1]) =>
      testModelProvider(workspaceId, input),
    onMutate: () => {
      probeGenRef.current += 1;
      setTestResult(null);
      return { gen: probeGenRef.current };
    },
    onSuccess: (result, _input, context) => {
      if (context?.gen !== probeGenRef.current) return;
      setTestResult(result);
    },
    // The request itself can fail (expired session, offline, 500). Without this
    // the spinner would just stop and the user would see no result at all.
    onError: (err, _input, context) => {
      if (context?.gen !== probeGenRef.current) return;
      setTestResult({
        success: false,
        error: err instanceof ImpersonationError ? err.message : "Connection failed",
        detail:
          err instanceof Error && !(err instanceof ImpersonationError) ? err.message : undefined,
      });
    },
  });

  function closeDialog() {
    setDialogOpen(false);
    setEditProvider(null);
    resetForm();
  }

  function resetForm() {
    setAdapter("");
    setProviderName("");
    setApiKey("");
    setBaseUrl("");
    setCustomModels([]);
    setModelProtocols({});
    clearTestResult();
    setSaveError(null);
    setAwsAccessKeyId("");
    setAwsSecretAccessKey("");
    setAwsRegion("us-east-1");
    setUseDefaultCredentials(false);
  }

  function openAddDialog() {
    setEditProvider(null);
    resetForm();
    setDialogOpen(true);
  }

  function openEditDialog(p: ModelProviderResponse) {
    setEditProvider(p);
    setAdapter(p.adapter);
    setProviderName(p.provider);
    setApiKey("");
    setBaseUrl(p.baseUrl || "");
    setCustomModels(p.customModels || []);
    setModelProtocols(
      ((p.config as Record<string, unknown>)?.modelProtocols as Record<string, string>) || {},
    );
    clearTestResult();
    setAwsAccessKeyId("");
    setAwsSecretAccessKey("");
    setAwsRegion((p.config as Record<string, string>)?.awsRegion || "us-east-1");
    setUseDefaultCredentials(false);
    setDialogOpen(true);
  }

  function handleSave() {
    setSaveError(null);
    // Build config with per-model protocol overrides — only picks that differ
    // from what the resolver would use anyway for that model.
    const trimmedModels = [...new Set(customModels.map((m) => m.trim()).filter(Boolean))];
    const filteredProtocols: Record<string, string> = {};
    for (const modelId of trimmedModels) {
      const proto = modelProtocols[modelId];
      if (proto && proto !== defaultApiProtocol(adapter, modelId)) {
        filteredProtocols[modelId] = proto;
      }
    }
    const config: Record<string, unknown> = {};
    if (Object.keys(filteredProtocols).length > 0) config.modelProtocols = filteredProtocols;
    const base: Record<string, unknown> = {
      adapter,
      provider: providerName,
      // Bedrock has no Base URL field; leave it out so an edit keeps the stored value.
      ...(adapterConfig?.credentialType === "aws"
        ? {}
        : getBaseUrlPayload(baseUrl, !!editProvider)),
      customModels: trimmedModels,
      withDefaultModels: true,
      ...(Object.keys(config).length > 0 ? { config } : {}),
    };

    if (adapterConfig?.credentialType === "aws") {
      base.awsRegion = awsRegion;
      if (useDefaultCredentials) {
        base.useDefaultCredentials = true;
      } else {
        base.awsAccessKeyId = awsAccessKeyId;
        base.awsSecretAccessKey = awsSecretAccessKey;
      }
    } else {
      if (apiKey) base.apiKey = apiKey;
    }

    if (editProvider) {
      updateMutation.mutate({
        id: editProvider.id,
        ...base,
      } as any);
    } else {
      createMutation.mutate(base as any);
    }
  }

  function handleTest() {
    const testData: Record<string, unknown> = { adapter };
    if (adapterConfig?.credentialType === "aws") {
      testData.awsRegion = awsRegion;
      if (useDefaultCredentials) {
        testData.useDefaultCredentials = true;
      } else {
        testData.awsAccessKeyId = awsAccessKeyId;
        testData.awsSecretAccessKey = awsSecretAccessKey;
      }
    } else if (apiKey) {
      testData.apiKey = apiKey;
    } else if (editProvider) {
      // Use stored key from DB
      testData.providerId = editProvider.id;
    }
    const trimmedBaseUrl = baseUrl.trim();
    if (adapterConfig?.credentialType !== "aws" && trimmedBaseUrl) {
      testData.baseUrl = trimmedBaseUrl;
    }
    testMutation.mutate(testData as any);
  }

  function handleAdapterChange(value: string) {
    const prevConfig = adapter ? ADAPTER_CONFIG[adapter] : null;
    setAdapter(value);
    clearTestResult();
    const config = ADAPTER_CONFIG[value];
    // Auto-fill provider name if empty or still matches previous adapter's default label
    if (config && (!providerName || providerName === prevConfig?.label)) {
      setProviderName(config.label);
    }
    setCustomModels([]);
    setModelProtocols({});
  }

  function addCustomModel() {
    const curatedModels = curatedModelsFor(adapter, baseUrl);
    if (curatedModels) {
      const used = new Set(customModels);
      const ids = curatedModels.map((m) => m.id);
      const first = defaultAdapterModel(adapter as LLMAdapter, ids);
      const next = first && !used.has(first) ? first : ids.find((id) => !used.has(id));
      if (!next) return;
      setCustomModels([...customModels, next]);
    } else {
      setCustomModels([...customModels, ""]);
    }
  }

  function removeCustomModel(index: number) {
    setCustomModels(customModels.filter((_, i) => i !== index));
  }

  function updateCustomModel(index: number, value: string) {
    const updated = [...customModels];
    const previous = updated[index];
    updated[index] = value;
    setCustomModels(updated);
    // Protocol picks are keyed by model ID, so carry the row's pick over to the new ID.
    if (previous !== value) {
      setModelProtocols(({ [value]: _, ...rest }) =>
        rest[previous] ? { ...rest, [value]: rest[previous] } : rest,
      );
    }
  }

  if (isLoading) {
    return <div className="text-sm text-muted-foreground">Loading...</div>;
  }

  // Upgrade prompt if BYOK is not enabled
  if (data && !data.byokEnabled) {
    return (
      <div className="space-y-6">
        <div className="-mx-4 -mt-4 flex h-11 items-center gap-3 border-b border-border px-4">
          <h2 className="text-[15px] font-medium">Model providers</h2>
          <p className="text-sm text-muted-foreground">Configure your own LLM API keys</p>
        </div>
        <div className="border">
          <div className="flex flex-col items-center gap-3 px-4 py-8">
            <p className="text-center text-sm text-muted-foreground">
              Bring Your Own Key (BYOK) lets you configure your own LLM API keys for this workspace.
              Available on Pro and Startups plans.
            </p>
            <Button
              variant="default"
              size="sm"
              onClick={() => (window.location.href = `/workspaces/${workspaceId}/settings/billing`)}
            >
              Upgrade plan
              <ArrowUpRight className="ml-1 h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
      </div>
    );
  }

  const providers = data?.providers ?? [];
  const isSaving = createMutation.isPending || updateMutation.isPending;
  const adapterConfig = adapter ? ADAPTER_CONFIG[adapter] : null;

  // Determine if save is allowed
  const hasCredentials =
    adapterConfig?.credentialType === "aws"
      ? useDefaultCredentials || (awsAccessKeyId && awsSecretAccessKey)
      : editProvider
        ? true // existing key is kept
        : !!apiKey;
  const hasRequiredBaseUrl = adapterConfig?.requiresBaseUrl ? !!baseUrl.trim() : true;
  const canSave = adapter && providerName && hasCredentials && hasRequiredBaseUrl;

  const curatedModelsForAdapter = adapter ? curatedModelsFor(adapter, baseUrl) : null;
  const isAddModelDisabled = curatedModelsForAdapter
    ? curatedModelsForAdapter.every((m) => customModels.includes(m.id))
    : false;

  const canTest =
    adapter &&
    (adapterConfig?.credentialType === "aws"
      ? useDefaultCredentials || (awsAccessKeyId && awsSecretAccessKey)
      : !!(apiKey || editProvider));

  return (
    <div className="space-y-6">
      <div className="-mx-4 -mt-4 flex h-11 items-center justify-between gap-3 border-b border-border px-4">
        <div className="flex min-w-0 items-center gap-3">
          <h2 className="text-[15px] font-medium">Model providers</h2>
          <p className="text-sm text-muted-foreground">Configure your own LLM API keys</p>
        </div>
        <AddButton onClick={openAddDialog}>Add provider</AddButton>
      </div>

      <div className="border">
        <div className="flex h-9 items-center border-b border-border px-4">
          <h3 className="text-[13px] font-medium">Configured providers</h3>
        </div>
        {providers.length === 0 ? (
          <div className="px-4 py-8 text-center text-sm text-muted-foreground">
            No API keys configured. Add a provider to use your own LLM keys.
          </div>
        ) : (
          <table className="data-table w-full">
            <thead>
              <tr className="border-b text-left">
                <th className="px-4 py-2 font-medium text-muted-foreground">Provider</th>
                <th className="px-4 py-2 font-medium text-muted-foreground">Adapter</th>
                <th className="px-4 py-2 font-medium text-muted-foreground">Key</th>
                <th className="px-4 py-2 font-medium text-muted-foreground">Status</th>
                <th className="w-20 px-4 py-2 font-medium text-muted-foreground"></th>
              </tr>
            </thead>
            <tbody>
              {providers.map((p) => {
                const cfg = ADAPTER_CONFIG[p.adapter];
                return (
                  <tr key={p.id} className="border-b last:border-b-0 hover:bg-muted">
                    <td className="px-4 py-2">{p.provider}</td>
                    <td className="px-4 py-2 text-muted-foreground">
                      <span className="flex items-center gap-2">
                        <ProviderIcon adapter={p.adapter} className="h-4 w-4 shrink-0" />
                        {cfg?.label ?? p.adapter}
                      </span>
                    </td>
                    <td className="px-4 py-2 text-muted-foreground">{p.keyPreview}</td>
                    <td className="px-4 py-2">
                      <span className={p.enabled ? "text-green-600" : "text-yellow-600"}>
                        {p.enabled ? "Enabled" : "Disabled"}
                      </span>
                    </td>
                    <td className="px-4 py-2">
                      <div className="flex items-center gap-1">
                        <Button variant="ghost" size="sm" onClick={() => openEditDialog(p)}>
                          Edit
                        </Button>
                        <DeleteIconButton
                          aria-label={`Delete provider ${p.provider}`}
                          onClick={() => {
                            deleteMutation.reset();
                            setDeleteTarget(p);
                          }}
                        />
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* Add/Edit Dialog */}
      <Dialog open={dialogOpen} onOpenChange={(open) => !open && closeDialog()}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{editProvider ? "Edit provider" : "Add provider"}</DialogTitle>
            <DialogDescription>
              {editProvider
                ? "Update the provider configuration."
                : "Configure an LLM provider with your own API key."}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            {/* Adapter selector */}
            <div className="space-y-2">
              <label htmlFor={`${formId}-adapter`} className="text-sm font-medium">
                Adapter
              </label>
              <Select value={adapter} onValueChange={handleAdapterChange} disabled={!!editProvider}>
                <SelectTrigger id={`${formId}-adapter`}>
                  <SelectValue placeholder="Select an adapter" />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(ADAPTER_CONFIG).map(([key, cfg]) => (
                    <SelectItem
                      key={key}
                      value={key}
                      icon={<ProviderIcon adapter={key} className="h-4 w-4" />}
                    >
                      {cfg.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {/* Provider name (user label) */}
            <div className="space-y-2">
              <label htmlFor={`${formId}-provider-name`} className="text-sm font-medium">
                Provider name
              </label>
              <Input
                id={`${formId}-provider-name`}
                value={providerName}
                onChange={(e) => setProviderName(e.target.value)}
                placeholder="e.g. My OpenAI, Production DeepSeek"
              />
              <p className="text-xs text-muted-foreground">
                A unique name for this provider in your workspace.
              </p>
            </div>

            {/* Credentials — conditional on adapter type */}
            {adapterConfig?.credentialType === "aws" ? (
              <div className="space-y-3">
                <h3 className="text-sm font-medium">AWS credentials</h3>
                <div className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    id={`${formId}-default-credentials`}
                    checked={useDefaultCredentials}
                    onChange={(e) => setUseDefaultCredentials(e.target.checked)}
                    className="rounded"
                  />
                  <label htmlFor={`${formId}-default-credentials`} className="text-sm">
                    Use default AWS credential chain
                  </label>
                </div>
                {!useDefaultCredentials && (
                  <>
                    <div className="space-y-2">
                      <label
                        htmlFor={`${formId}-aws-key`}
                        className="text-xs text-muted-foreground"
                      >
                        Access key ID
                      </label>
                      <Input
                        id={`${formId}-aws-key`}
                        value={awsAccessKeyId}
                        onChange={(e) => setAwsAccessKeyId(e.target.value)}
                        placeholder="AKIA..."
                      />
                    </div>
                    <div className="space-y-2">
                      <label
                        htmlFor={`${formId}-aws-secret`}
                        className="text-xs text-muted-foreground"
                      >
                        Secret access key
                      </label>
                      <Input
                        type="password"
                        id={`${formId}-aws-secret`}
                        value={awsSecretAccessKey}
                        onChange={(e) => setAwsSecretAccessKey(e.target.value)}
                        placeholder="Secret key"
                      />
                    </div>
                  </>
                )}
                <div className="space-y-2">
                  <label htmlFor={`${formId}-aws-region`} className="text-xs text-muted-foreground">
                    Region
                  </label>
                  <Input
                    id={`${formId}-aws-region`}
                    value={awsRegion}
                    onChange={(e) => setAwsRegion(e.target.value)}
                    placeholder="us-east-1"
                  />
                </div>
              </div>
            ) : adapterConfig ? (
              <div className="space-y-2">
                <label htmlFor={`${formId}-api-key`} className="text-sm font-medium">
                  API key{editProvider ? " (leave blank to keep current)" : ""}
                </label>
                <Input
                  type="password"
                  id={`${formId}-api-key`}
                  value={apiKey}
                  onChange={(e) => {
                    setApiKey(e.target.value);
                    clearTestResult();
                  }}
                  placeholder={editProvider ? editProvider.keyPreview : "sk-..."}
                />
              </div>
            ) : null}

            {/* Base URL — hidden for Bedrock (uses AWS regions, not URLs) */}
            {adapterConfig && adapterConfig.credentialType !== "aws" && (
              <div className="space-y-2">
                <label htmlFor={`${formId}-base-url`} className="text-sm font-medium">
                  Base URL{adapterConfig.requiresBaseUrl ? "" : " (optional)"}
                </label>
                <Input
                  id={`${formId}-base-url`}
                  value={baseUrl}
                  onChange={(e) => {
                    setBaseUrl(e.target.value);
                    clearTestResult();
                  }}
                  placeholder={
                    adapterConfig.requiresBaseUrl
                      ? "https://your-resource.openai.azure.com"
                      : ADAPTER_DEFAULT_BASE_URL[adapter]
                        ? `Default: ${ADAPTER_DEFAULT_BASE_URL[adapter]}`
                        : "Leave blank for default"
                  }
                />
              </div>
            )}

            {/* Models */}
            {adapterConfig && (
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-medium">Models</h3>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={addCustomModel}
                    disabled={isAddModelDisabled}
                  >
                    <Plus className="mr-1 h-3 w-3" />
                    Add model
                  </Button>
                </div>

                {(() => {
                  const protocols = ADAPTER_AVAILABLE_PROTOCOLS[adapter];
                  const hasMultipleProtocols = protocols && protocols.length > 1;
                  const curatedModels = curatedModelsFor(adapter, baseUrl);
                  const suggestions = ADAPTER_MODELS[adapter as LLMAdapter];

                  const rows = customModels.map((model, i) => (
                    <div key={i} className="flex items-center gap-2">
                      {curatedModels ? (
                        <Select value={model} onValueChange={(v) => updateCustomModel(i, v)}>
                          <SelectTrigger aria-label={`Model ${i + 1}`} className="flex-1">
                            <SelectValue placeholder="Select a model" />
                          </SelectTrigger>
                          <SelectContent>
                            {model && !curatedModels.some((m) => m.id === model) && (
                              <SelectItem key={model} value={model} disabled>
                                {model} (Unsupported)
                              </SelectItem>
                            )}
                            {curatedModels
                              .filter((m) => m.id === model || !customModels.includes(m.id))
                              .map((m) => (
                                <SelectItem key={m.id} value={m.id}>
                                  {m.label}
                                </SelectItem>
                              ))}
                          </SelectContent>
                        </Select>
                      ) : (
                        <Input
                          aria-label={`Model ${i + 1}`}
                          value={model}
                          list={suggestions ? "curated-model-ids" : undefined}
                          onChange={(e) => updateCustomModel(i, e.target.value)}
                          placeholder={
                            {
                              azure: "e.g. my-gpt4-deployment",
                              "amazon-bedrock": "e.g. anthropic.claude-v2",
                              openrouter: "e.g. openai/gpt-4o",
                            }[adapter] || "Model ID"
                          }
                          className="flex-1"
                        />
                      )}
                      {hasMultipleProtocols && (
                        <Select
                          value={modelProtocols[model] || defaultApiProtocol(adapter, model)}
                          onValueChange={(v) =>
                            setModelProtocols((prev) => ({ ...prev, [model]: v }))
                          }
                        >
                          <SelectTrigger
                            aria-label={`API protocol for model ${i + 1}`}
                            className="w-[180px]"
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {protocols.map((p) => (
                              <SelectItem key={p.value} value={p.value}>
                                {p.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      )}
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => removeCustomModel(i)}
                      >
                        <X className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  ));

                  return (
                    <>
                      {rows}
                      {!curatedModels && suggestions && (
                        <datalist id="curated-model-ids">
                          {suggestions.map((m) => (
                            <option key={m.id} value={m.id} />
                          ))}
                        </datalist>
                      )}
                    </>
                  );
                })()}

                {customModels.length === 0 && (
                  <p className="text-xs text-muted-foreground">
                    Add model IDs you want to use with this provider.
                  </p>
                )}
              </div>
            )}

            {/* Test Connection */}
            <div className="flex flex-col gap-2">
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!canTest || testMutation.isPending}
                  onClick={handleTest}
                >
                  {testMutation.isPending && <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />}
                  Test connection
                </Button>
                {testResult?.success && (
                  <span className="flex items-center gap-1 text-xs">
                    <CheckCircle2 className="h-3.5 w-3.5 text-green-600" />
                    <span className="text-green-600">Connected</span>
                  </span>
                )}
              </div>
              {testResult && !testResult.success && (
                <div className="flex min-w-0 flex-col gap-0.5 text-xs text-destructive">
                  <div className="flex items-start gap-1">
                    <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span className="min-w-0 break-words">{testResult.error}</span>
                  </div>
                  {testResult.detail && (
                    // Indent past the icon (h-3.5) and its gap-1 so the detail
                    // aligns under the headline text.
                    <span className="min-w-0 break-words pl-[1.125rem] text-muted-foreground">
                      {testResult.detail}
                    </span>
                  )}
                </div>
              )}
            </div>
          </div>

          {saveError && (
            <div className="flex items-center gap-1 text-xs text-destructive">
              <XCircle className="h-3.5 w-3.5" />
              {saveError}
            </div>
          )}

          <DialogFooter>
            <Button variant="outline" onClick={closeDialog}>
              Cancel
            </Button>
            <Button onClick={handleSave} disabled={!canSave || isSaving}>
              {isSaving && <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />}
              {editProvider ? "Update" : "Save"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete Confirmation Dialog */}
      <Dialog
        open={!!deleteTarget}
        onOpenChange={(open) => {
          if (!open) {
            setDeleteTarget(null);
            deleteMutation.reset();
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete provider</DialogTitle>
            <DialogDescription>
              Are you sure you want to delete {deleteTarget?.provider}? Models from this provider
              will no longer be available.
            </DialogDescription>
          </DialogHeader>
          {deleteMutation.error instanceof ImpersonationError && (
            <p role="alert" className="text-sm text-destructive">
              {deleteMutation.error.message}
            </p>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleteTarget(null)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={deleteMutation.isPending}
              onClick={() => deleteTarget && deleteMutation.mutate(deleteTarget.id)}
            >
              {deleteMutation.isPending && <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />}
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
