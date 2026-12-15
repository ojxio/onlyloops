import type { OnlyLoopsModule, ProviderConfig } from "../../core/types.js";
import { ProviderRequestError } from "../../providers/http-transport.js";
import { discoverLocalProviders, type DiscoveryOptions } from "./discovery.js";
import { ProviderRouter, type VirtualModelDefinition } from "./router.js";

export interface DiscoveryRouterModuleOptions extends DiscoveryOptions {
  providers?: ProviderConfig[];
  cooldownMs?: number;
  virtualModels?: VirtualModelDefinition[];
}

export function createDiscoveryRouterModule(
  options: DiscoveryRouterModuleOptions = {},
): OnlyLoopsModule & { router: ProviderRouter } {
  const providers = options.providers ?? discoverLocalProviders(options);
  const router = new ProviderRouter({
    providers,
    cooldownMs: options.cooldownMs,
    virtualModels: options.virtualModels,
  });

  return {
    name: "discovery-router",
    router,
    resolveTarget(ctx) {
      return router.resolve({
        sessionId: ctx.sessionId,
        requestedModel: ctx.requestedModel,
        requestedProviderId: ctx.requestedProviderId,
        turn: ctx.turn,
        promptPreview: ctx.promptPreview,
        failedProviderIds: ctx.failedProviderIds,
      });
    },
    onModelError(error, target, ctx) {
      if (ctx.requestedProviderId) return { retry: false };
      const retryable =
        error instanceof ProviderRequestError
          ? error.retryable
          : /429|rate limit|overloaded|timeout|ECONNREFUSED|503|502/i.test(String(error));
      if (!retryable) return { retry: false };
      router.markCooldown(target.provider.id);
      const hasBackup = router.listProviders().some((p) => p.id !== target.provider.id && !router.isCoolingDown(p.id));
      return {
        retry: hasBackup,
        reason: `provider ${target.provider.id} cooled down after retryable error`,
      };
    },
  };
}

export { discoverLocalProviders, sanitizeProviders, collectKnownSecrets, type DiscoveryOptions, type SanitizedProvider } from "./discovery.js";
export { ProviderRouter, type VirtualModelDefinition } from "./router.js";
export {
  AuthStorage,
  resolveAuthStorePath,
  readAuthStoreFile,
  readAuthStoreFileStrict,
  normalizeAuthCredential,
  type ApiKeyCredential,
  type OAuthCredential,
  type AuthCredential,
  type AuthStorageData,
  type CredentialSummary,
  type AuthStorageOptions,
} from "./auth-storage.js";
export {
  BUILTIN_PROVIDERS,
  findBuiltinProvider,
  canonicalizeProviderId,
  resolveModelsConfigPath,
  loadModelsConfigFile,
  discoverOnlyloopsProviders,
  createStarterModelsJson,
  stripJsonComments,
  normalizeProviderApi,
  type BuiltinProviderDefinition,
  type ModelsConfigDiagnostic,
  type LoadedModelsConfig,
  type ModelsConfigOptions,
} from "./models-config.js";
export {
  resolveConfigValue,
  partitionConfigHeaders,
  isCommandConfigValue,
  getConfigValueEnvVarNames,
  clearConfigValueCache,
  clearConfigValueCacheEntry,
  clearConfigValueCacheForScope,
  getCachedConfigValue,
  collectCachedConfigSecrets,
  type ResolveConfigValueOptions,
} from "./resolve-config-value.js";
export {
  loginProvider,
  logoutProvider,
  generatePkcePair,
  parseAuthorizationInput,
  extractCopilotBaseUrlFromToken,
  exchangeGitHubCopilotToken,
  type LoginMethod,
  type LoginInteraction,
  type LoginOptions,
  type LoginResult,
} from "./login.js";
