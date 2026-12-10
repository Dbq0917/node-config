import { Util } from './util.js';

export const GRAY_ROUTING_PATH = 'grayRouting.providers';
export const GRAY_ROUTING_DISABLED_ENV_VARS = Object.freeze([
  'GRAY_ROUTING_DISABLED_IDS',
  'GRAY_ROUTING_EXCLUDE_PROVIDERS',
]);

const ID_ALIASES = ['id', 'providerId', 'code'];
const WEIGHT_ALIASES = ['weight', 'trafficWeight'];
const TIMEOUT_ALIASES = ['timeoutMs', 'timeout', 'requestTimeoutMs'];
const ADDRESS_ALIASES = ['address', 'url', 'endpoint', 'baseUrl'];

export class GrayRoutingConfigurationError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'GrayRoutingConfigurationError';
    this.issues = Array.isArray(details.issues) ? details.issues : [];
    this.providerId = details.providerId ?? null;
  }
}

export class GrayRoutingRouteError extends Error {
  constructor(message, attempts = []) {
    super(message);
    this.name = 'GrayRoutingRouteError';
    this.attempts = attempts;
  }
}

function coercePositiveNumber(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : null;
  }

  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }

  return null;
}

function readId(record) {
  for (const alias of ID_ALIASES) {
    if (Object.prototype.hasOwnProperty.call(record, alias) && record[alias] !== undefined && record[alias] !== null) {
      const id = String(record[alias]).trim();
      return id || null;
    }
  }
  return null;
}

function readPositiveField(record, aliases, label, issues, providerContext) {
  for (const alias of aliases) {
    if (!Object.prototype.hasOwnProperty.call(record, alias) || record[alias] === undefined) {
      continue;
    }

    const value = record[alias];
    const normalized = coercePositiveNumber(value);
    if (normalized === null) {
      issues.push(`${providerContext}: ${label} must be a positive finite number, received ${JSON.stringify(value)}`);
      return undefined;
    }
    return normalized;
  }

  return undefined;
}

function normalizeAddress(value, providerContext, issues) {
  if (typeof value !== 'string' || value.trim() === '') {
    issues.push(`${providerContext}: address is required and must be a non-empty http(s) URL`);
    return null;
  }

  let url;
  try {
    url = new URL(value.trim());
  } catch {
    issues.push(`${providerContext}: address is not a valid URL: ${value}`);
    return null;
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    issues.push(`${providerContext}: address must use http or https: ${value}`);
    return null;
  }

  if (!url.hostname) {
    issues.push(`${providerContext}: address must include a host: ${value}`);
    return null;
  }

  return url.toString();
}

function readProviderFields(record, { requireAll = true, index = null } = {}) {
  const issues = [];
  const context = index === null ? 'provider' : `provider[${index}]`;
  const id = readId(record);
  const providerContext = id ? `provider ${id}` : context;
  const fields = {};

  if (id) {
    fields.id = id;
  } else if (requireAll) {
    issues.push(`${context}: id/编号 is required`);
  }

  const weight = readPositiveField(record, WEIGHT_ALIASES, 'weight/权重', issues, providerContext);
  if (weight !== undefined) {
    fields.weight = weight;
  } else if (requireAll && !issues.some((issue) => issue.includes('weight/权重'))) {
    issues.push(`${providerContext}: weight/权重 is required and must be positive`);
  }

  const timeoutMs = readPositiveField(record, TIMEOUT_ALIASES, 'timeout/超时', issues, providerContext);
  if (timeoutMs !== undefined) {
    fields.timeoutMs = timeoutMs;
  } else if (requireAll && !issues.some((issue) => issue.includes('timeout/超时'))) {
    issues.push(`${providerContext}: timeout/超时 is required and must be positive milliseconds`);
  }

  let address;
  for (const alias of ADDRESS_ALIASES) {
    if (Object.prototype.hasOwnProperty.call(record, alias) && record[alias] !== undefined) {
      address = normalizeAddress(record[alias], providerContext, issues);
      break;
    }
  }
  if (address) {
    fields.address = address;
  } else if (requireAll && !issues.some((issue) => issue.includes('address'))) {
    issues.push(`${providerContext}: address/地址 is required`);
  }

  return { fields, issues };
}

export function normalizeProvider(input, index = null) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new GrayRoutingConfigurationError(
      `Gray routing provider at index ${index ?? '?'} must be an object`,
      { issues: ['provider must be an object'] },
    );
  }

  const { fields, issues } = readProviderFields(input, { requireAll: true, index });
  if (issues.length > 0) {
    throw new GrayRoutingConfigurationError('Gray routing provider configuration is incomplete or invalid', {
      issues,
      providerId: fields.id ?? null,
    });
  }

  return Object.freeze({ ...fields });
}

export function normalizeProviderList(input, label = 'providers') {
  if (!Array.isArray(input)) {
    throw new GrayRoutingConfigurationError(`${label} must be an array of provider records`, {
      issues: [`${label} must be an array`],
    });
  }

  const providers = input.map((provider, index) => normalizeProvider(provider, index));
  const seen = new Set();
  for (const provider of providers) {
    if (seen.has(provider.id)) {
      throw new GrayRoutingConfigurationError(`Duplicate gray routing provider id: ${provider.id}`, {
        issues: [`duplicate provider id ${provider.id}`],
        providerId: provider.id,
      });
    }
    seen.add(provider.id);
  }

  return providers;
}

export function coerceProviderLayer(input) {
  if (input === undefined || input === null) {
    return [];
  }

  if (Array.isArray(input)) {
    return input;
  }

  if (typeof input !== 'object') {
    return [input];
  }

  if (ID_ALIASES.some((alias) => Object.prototype.hasOwnProperty.call(input, alias))) {
    return [input];
  }

  return Object.entries(input).map(([id, value]) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return { id, ...value };
    }
    return { id, value };
  });
}

export function parseDisabledProviderIds(value) {
  if (value === undefined || value === null || value === '') {
    return [];
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return parseDisabledProviderIds(parsed);
        }
      } catch {
        // Fall through to the comma-separated format for a clear validation error later.
      }
    }
  }

  const values = Array.isArray(value) ? value : String(value).split(/[,\s;]+/);
  const ids = values.map((item) => String(item).trim()).filter(Boolean);
  return [...new Set(ids)];
}

export function createGrayRoutingRegistry({
  baseline,
  overrides = [],
  layers,
  disabledIds = [],
  requiredIds,
} = {}) {
  const providerLayers = layers
    ? [...layers]
    : [baseline, ...(Array.isArray(overrides) ? overrides : [overrides])];

  if (providerLayers.length === 0 || providerLayers.every((layer) => layer === undefined || layer === null)) {
    throw new GrayRoutingConfigurationError('No gray routing provider configuration was found', {
      issues: ['at least one provider layer is required'],
    });
  }

  const [baselineLayer, ...overrideLayers] = providerLayers;
  const baselineProviders = normalizeProviderList(coerceProviderLayer(baselineLayer), 'baseline providers');
  const expectedIds = requiredIds
    ? [...new Set(requiredIds.map((id) => String(id).trim()).filter(Boolean))]
    : baselineProviders.map((provider) => provider.id);

  if (expectedIds.length === 0) {
    throw new GrayRoutingConfigurationError('Gray routing cohort must contain at least one provider', {
      issues: ['requiredIds is empty'],
    });
  }

  const providersById = new Map(baselineProviders.map((provider) => [provider.id, { ...provider }]));

  for (const [layerIndex, layer] of overrideLayers.entries()) {
    for (const patchInput of coerceProviderLayer(layer)) {
      const patchContext = `override layer ${layerIndex + 1}`;
      const patchId = readId(patchInput);
      if (!patchId) {
        throw new GrayRoutingConfigurationError(`${patchContext} contains a provider without an id`, {
          issues: ['override provider id/编号 is required'],
        });
      }

      const current = providersById.get(patchId);
      if (!current) {
        throw new GrayRoutingConfigurationError(
          `Override references provider "${patchId}" outside the required three-provider cohort`,
          {
            providerId: patchId,
            issues: [`unknown provider id ${patchId}; keyed overrides cannot add or replace the cohort`],
          },
        );
      }

      const { fields: patchFields, issues } = readProviderFields(patchInput, { requireAll: false });
      if (issues.length > 0) {
        throw new GrayRoutingConfigurationError(`Invalid override for provider ${patchId}`, {
          issues,
          providerId: patchId,
        });
      }

      providersById.set(patchId, { ...current, ...patchFields });
    }
  }

  const providers = expectedIds.map((id, index) => {
    const record = providersById.get(id);
    if (!record) {
      throw new GrayRoutingConfigurationError(`Required gray routing provider is missing: ${id}`, {
        providerId: id,
        issues: [`provider ${id} disappeared after layered merge`],
      });
    }
    return normalizeProvider(record, index);
  });

  const disabled = parseDisabledProviderIds(disabledIds);
  const disabledSet = new Set(disabled);
  for (const id of disabled) {
    if (!providersById.has(id)) {
      throw new GrayRoutingConfigurationError(`Cannot disable unknown gray routing provider: ${id}`, {
        providerId: id,
        issues: [`disabled id ${id} is not present in the validated cohort`],
      });
    }
  }

  const activeProviders = providers.filter((provider) => !disabledSet.has(provider.id));
  if (activeProviders.length === 0) {
    throw new GrayRoutingConfigurationError('At least one gray routing provider must remain active', {
      issues: ['all providers are disabled'],
    });
  }

  return Object.freeze({
    providers: Object.freeze(providers),
    providersById: new Map(providers.map((provider) => [provider.id, provider])),
    disabledIds: Object.freeze(disabled),
    activeProviders: Object.freeze(activeProviders),
  });
}

export function reconcileConfigSources(sources, options = {}) {
  const path = options.path ?? GRAY_ROUTING_PATH;
  const layers = [];

  for (const source of sources ?? []) {
    const parsed = source?.parsed ?? source?.config ?? source;
    const layer = Util.getPath(parsed, path);
    if (layer !== undefined) {
      layers.push(layer);
    }
  }

  if (layers.length === 0) {
    throw new GrayRoutingConfigurationError(`No gray routing providers found at ${path}`, {
      issues: [`missing configuration path ${path}`],
    });
  }

  const disabledIds = options.disabledIds
    ?? GRAY_ROUTING_DISABLED_ENV_VARS.map((name) => process.env[name]).find((value) => value !== undefined && value !== '');

  return createGrayRoutingRegistry({ layers, disabledIds, requiredIds: options.requiredIds });
}

export function createWeightedSelector(providers, { random = Math.random } = {}) {
  const list = [...providers];
  if (list.length === 0) {
    throw new GrayRoutingConfigurationError('Cannot select from an empty provider list');
  }

  const segments = [];
  let totalWeight = 0;
  for (const provider of list) {
    const weight = coercePositiveNumber(provider?.weight);
    if (weight === null) {
      throw new GrayRoutingConfigurationError(`Provider ${provider?.id ?? '?'} has invalid weight`);
    }
    totalWeight += weight;
    segments.push({ id: provider.id, end: totalWeight });
  }

  const byId = new Map(list.map((provider) => [provider.id, provider]));

  return function select() {
    const sample = random();
    if (typeof sample !== 'number' || !Number.isFinite(sample) || sample < 0 || sample >= 1) {
      throw new Error('Weighted selector random source must return a number in [0, 1)');
    }

    const target = sample * totalWeight;
    const segment = segments.find((candidate) => target < candidate.end) ?? segments[segments.length - 1];
    return byId.get(segment.id);
  };
}

export function selectWeightedProvider(providers, random) {
  return createWeightedSelector(providers, { random })();
}

async function defaultSend(request, { signal }) {
  const url = new URL(request.path ?? '/', request.provider.address);
  return fetch(url, { ...request.init, signal });
}

function candidateProviders(registry, random) {
  const providers = registry.activeProviders ?? registry;
  const selected = createWeightedSelector(providers, { random })();
  return [selected, ...providers.filter((provider) => provider.id !== selected.id)];
}

export async function routeGrayRequest(registry, request = {}, options = {}) {
  const providers = registry.activeProviders ?? registry;
  if (!Array.isArray(providers) || providers.length === 0) {
    throw new GrayRoutingRouteError('No active gray routing providers are available');
  }

  const random = options.random ?? Math.random;
  const candidates = candidateProviders(registry, random);
  const send = options.send ?? defaultSend;
  const externalSignal = options.signal ?? request.signal;
  const startedAt = options.now?.() ?? performance.now();
  const attempts = [];

  for (const provider of candidates) {
    const timeoutSignal = AbortSignal.timeout(provider.timeoutMs);
    const signal = externalSignal ? AbortSignal.any([externalSignal, timeoutSignal]) : timeoutSignal;

    try {
      const response = await send({ ...request, provider }, { signal });
      if (response && typeof response.ok === 'boolean' && !response.ok) {
        throw new Error(`provider responded with HTTP ${response.status}`);
      }

      return {
        provider,
        response,
        attempts,
        elapsedMs: (options.now?.() ?? performance.now()) - startedAt,
      };
    } catch (error) {
      attempts.push({
        id: provider.id,
        timeoutMs: provider.timeoutMs,
        error: error?.name === 'AbortError' ? 'timeout' : String(error?.message ?? error),
      });
      if (externalSignal?.aborted) {
        throw error;
      }
    }
  }

  throw new GrayRoutingRouteError('All gray routing providers failed', attempts);
}
