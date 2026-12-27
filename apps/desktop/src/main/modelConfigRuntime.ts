import type { ModelConfig } from '../shared/types'
import type { SecretStore } from './secrets'
import { LEGACY_CREDENTIAL_REF } from './secrets'

/**
 * Add renderer-safe credential availability flags. Raw keys never leave the
 * main process; each profile only exposes whether its own secret slot is set.
 */
export function hydrateModelConfig(
  config: Omit<ModelConfig, 'hasApiKey'>,
  secrets: SecretStore
): ModelConfig {
  const profiles = (config.profiles || []).map((profile) => ({
    ...profile,
    hasApiKey: secrets.hasApiKey(profile.credentialRef || profile.id)
  }))
  const active = profiles.find((profile) => profile.id === (config.profileId || config.selectedModelId))
    || profiles[0]
  const activeRef = config.credentialRef || active?.credentialRef || active?.id || LEGACY_CREDENTIAL_REF
  return {
    ...config,
    profiles,
    hasApiKey: secrets.hasApiKey(activeRef)
  }
}

export function activeModelApiKey(config: ModelConfig, secrets: SecretStore): string | undefined {
  const active = config.profiles?.find((profile) => profile.id === (config.profileId || config.selectedModelId))
    || config.profiles?.[0]
  const credentialRef = config.credentialRef || active?.credentialRef || active?.id || LEGACY_CREDENTIAL_REF
  return secrets.getApiKey(credentialRef)
}
