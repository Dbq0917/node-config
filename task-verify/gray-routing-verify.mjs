import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

import { Load } from '../lib/util.js';
import {
  createGrayRoutingRegistry,
  reconcileConfigSources,
  routeGrayRequest,
} from '../lib/gray-routing.js';

export const taskVerifyDir = path.dirname(fileURLToPath(import.meta.url));
export const fixtureDir = path.join(taskVerifyDir, 'fixtures', 'gray-config');

export const baselineProviders = [
  {
    id: 'east',
    weight: 40,
    timeoutMs: 300,
    address: 'http://gray-east.example:8081/',
  },
  {
    id: 'north',
    weight: 35,
    timeoutMs: 400,
    address: 'http://gray-north.example:8082/',
  },
  {
    id: 'south',
    weight: 25,
    timeoutMs: 500,
    address: 'http://gray-south.example:8083/',
  },
];

export const eastOnlyOverride = [
  {
    id: 'east',
    weight: 55,
    timeoutMs: 250,
  },
];

export function summarize(samples) {
  const sorted = [...samples].sort((left, right) => left - right);
  const at = (ratio) => sorted[Math.min(sorted.length - 1, Math.ceil(ratio * sorted.length) - 1)];
  const mean = samples.reduce((sum, value) => sum + value, 0) / samples.length;
  return {
    min: sorted[0],
    median: at(0.5),
    p95: at(0.95),
    p99: at(0.99),
    max: sorted[sorted.length - 1],
    mean,
  };
}

export async function startJsonProvider({ delayMs = 0, statusCode = 200, body = { ok: true } } = {}) {
  const server = http.createServer((request, response) => {
    const payload = JSON.stringify({ ...body, url: request.url, at: Date.now() });
    setTimeout(() => {
      response.writeHead(statusCode, { 'content-type': 'application/json' });
      response.end(payload);
    }, delayMs);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const address = server.address();
  return {
    server,
    port: address.port,
    baseUrl: `http://127.0.0.1:${address.port}`,
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

export async function closeProviders(providers) {
  await Promise.all(providers.map((provider) => provider.close()));
}

export function loadFixtureRegistry(disabledIds = []) {
  const load = new Load({
    configDir: fixtureDir,
    nodeEnv: ['staging'],
    hostName: 'gray-verify-host',
  });
  load.scan();
  return reconcileConfigSources(load.getSources(), { disabledIds });
}

export function measureFixtureLoad(rounds = 51) {
  loadFixtureRegistry([]);
  const samples = [];
  for (let index = 0; index < rounds; index += 1) {
    const started = performance.now();
    const registry = loadFixtureRegistry([]);
    samples.push(performance.now() - started);
    if (registry.providers.length !== 3) {
      throw new Error(`fixture load returned ${registry.providers.length} providers`);
    }
  }
  return summarize(samples);
}

export async function runRoutedRequests(registry, requests, { random = Math.random } = {}) {
  const latencies = [];
  const selectedCounts = {};

  for (let index = 0; index < requests; index += 1) {
    const started = performance.now();
    const result = await routeGrayRequest(
      registry,
      { path: '/ping' },
      { random },
    );
    latencies.push(performance.now() - started);
    selectedCounts[result.provider.id] = (selectedCounts[result.provider.id] ?? 0) + 1;
  }

  return { latency: summarize(latencies), selectedCounts };
}

export function createLocalTailRegistry(localProviders, disabledIds = ['east']) {
  const byId = new Map(localProviders.map((provider) => [provider.id, provider]));
  const baseline = baselineProviders.map((provider) => ({
    ...provider,
    address: byId.get(provider.id).baseUrl,
  }));
  return createGrayRoutingRegistry({ baseline, disabledIds });
}
