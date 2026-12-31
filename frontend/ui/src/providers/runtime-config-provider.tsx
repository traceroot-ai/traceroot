"use client";

import { createContext, useContext } from "react";
import { runtimeConfig, type RuntimeConfig } from "@/lib/runtime-config";

const RuntimeConfigContext = createContext<RuntimeConfig | null>(null);
export const RuntimeConfigProvider = RuntimeConfigContext.Provider;

export function useRuntimeConfig(): RuntimeConfig {
  return useContext(RuntimeConfigContext) ?? runtimeConfig();
}
