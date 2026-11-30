// supabase/functions/_shared/moderation-mode-selector.ts
// Secure server-side moderation mode selector.
// Supports 4 Supabase-controlled moderation combinations:
// 1. Supabase + OpenAI (baseline): azureEnabled=false, googleCloudEnabled=false
// 2. Supabase + OpenAI + Azure: azureEnabled=true, googleCloudEnabled=false
// 3. Supabase + OpenAI + Google: azureEnabled=false, googleCloudEnabled=true
// 4. Supabase + OpenAI + Azure + Google: azureEnabled=true, googleCloudEnabled=true
// Fails closed if required system settings are missing or killswitch vetoes.

import type { SupabaseClient } from "@supabase/supabase-js";

export type ModerationProviderMode = "baseline" | "azure" | "google_cloud" | "dual_cloud";

export interface ModerationSettingsState {
  automationEnabled: boolean;
  azureEnabled: boolean;
  googleCloudEnabled: boolean;
}

export interface ModerationModeResolution {
  enabled: boolean;
  allowed: boolean;
  mode?: ModerationProviderMode;
  reason?: string;
  error?: string;
  settings: ModerationSettingsState;
}

export async function resolveModerationMode(
  supabase: SupabaseClient
): Promise<ModerationModeResolution> {
  const { data, error } = await supabase
    .from("app_system_settings")
    .select("setting_key, setting_value")
    .in("setting_key", [
      "moderation_automation_enabled",
      "moderation_azure_enabled",
      "moderation_google_cloud_enabled",
    ]);

  if (error) {
    return {
      enabled: false,
      allowed: false,
      error: `SYSTEM_SETTINGS_QUERY_FAILED: ${error.message}`,
      settings: { automationEnabled: false, azureEnabled: false, googleCloudEnabled: false },
    };
  }

  if (!data) {
    return {
      enabled: false,
      allowed: false,
      error: "FAILED_TO_LOAD_MODERATION_SETTINGS: NO_DATA",
      settings: { automationEnabled: false, azureEnabled: false, googleCloudEnabled: false },
    };
  }

  const map = new Map<string, string>();
  for (const { setting_key, setting_value } of data) {
    if (map.has(setting_key) || (setting_value !== "true" && setting_value !== "false")) {
      return {
        enabled: false,
        allowed: false,
        error: "INVALID_MODERATION_SETTING",
        settings: { automationEnabled: false, azureEnabled: false, googleCloudEnabled: false },
      };
    }
    map.set(setting_key, setting_value);
  }

  // Ensure all required system settings exist in database
  const requiredKeys = [
    "moderation_automation_enabled",
    "moderation_azure_enabled",
    "moderation_google_cloud_enabled",
  ];
  for (const key of requiredKeys) {
    if (!map.has(key)) {
      return {
        enabled: false,
        allowed: false,
        error: `MISSING_SYSTEM_SETTING: ${key}`,
        settings: { automationEnabled: false, azureEnabled: false, googleCloudEnabled: false },
      };
    }
  }

  const automationEnabled = map.get("moderation_automation_enabled") === "true";
  const azureEnabled = map.get("moderation_azure_enabled") === "true";
  const googleCloudEnabled = map.get("moderation_google_cloud_enabled") === "true";

  const settings: ModerationSettingsState = {
    automationEnabled,
    azureEnabled,
    googleCloudEnabled,
  };

  // Kill switch: when moderation_automation_enabled is false, automation is disabled
  if (!automationEnabled) {
    return {
      enabled: false,
      allowed: false,
      reason: "MODERATION_AUTOMATION_DISABLED",
      settings,
    };
  }

  // Combination 4: Both Azure and Google Cloud enabled (dual cloud mode)
  if (azureEnabled && googleCloudEnabled) {
    return {
      enabled: true,
      allowed: true,
      mode: "dual_cloud",
      settings,
    };
  }

  // Combination 3: Google Cloud only
  if (googleCloudEnabled) {
    return {
      enabled: true,
      allowed: true,
      mode: "google_cloud",
      settings,
    };
  }

  // Combination 2: Azure only
  if (azureEnabled) {
    return {
      enabled: true,
      allowed: true,
      mode: "azure",
      settings,
    };
  }

  // Combination 1: Baseline default when neither cloud provider switch is active
  return {
    enabled: true,
    allowed: true,
    mode: "baseline",
    settings,
  };
}
