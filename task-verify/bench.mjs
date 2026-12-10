#!/usr/bin/env node

import { performance } from 'node:perf_hooks';

import { createGrayRoutingRegistry } from '../lib/gray-routing.js';
import {
  baselineProviders,
  closeProviders,
  createLocalTailRegistry,
  eastOnlyOverride,
  measureFixtureLoad,
  runRoutedRequests,
  startJsonProvider,
} from './gray-routing-verify.mjs';

const failures = [];
function assertBudget(name, condition, detail) {
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${name}${detail ? `  -- ${detail}` : ''}`);
  if (!condition) failures.push(name);
}

const loadStats = measureFixtureLoad(101);
console.log(`load+check ms: min=${loadStats.min.toFixed(3)} median=${loadStats.median.toFixed(3)} p95=${loadStats.p95.toFixed(3)} p99=${loadStats.p99.toFixed(3)} max=${loadStats.max.toFixed(3)}`);
assertBudget('load median <= 8ms', loadStats.median <= 8, `${loadStats.median.toFixed(3)}ms`);
assertBudget('load p95 <= 8ms', loadStats.p95 <= 8, `${loadStats.p95.toFixed(3)}ms`);

const reconciliationCycles = 500;
const cycleStarted = performance.now();
for (let index = 0; index < reconciliationCycles; index += 1) {
  const registry = createGrayRoutingRegistry({
    layers: [baselineProviders, eastOnlyOverride],
    disabledIds: 'east',
  });
  if (registry.providers.length !== 3 || registry.activeProviders.length !== 2) {
    throw new Error('reconciliation cycle returned an invalid cohort');
  }
}
const cycleElapsed = performance.now() - cycleStarted;
console.log(`reconciliation cycles=${reconciliationCycles} total=${cycleElapsed.toFixed(2)}ms avg=${(cycleElapsed / reconciliationCycles).toFixed(4)}ms`);

const eastBad = await startJsonProvider({ delayMs: 1900 });
eastBad.id = 'east';
const northHealthy = await startJsonProvider({ delayMs: 2 });
northHealthy.id = 'north';
const southHealthy = await startJsonProvider({ delayMs: 2 });
southHealthy.id = 'south';
const localProviders = [eastBad, northHealthy, southHealthy];

try {
  const legacyStarted = performance.now();
  const legacyResponse = await fetch(`${eastBad.baseUrl}/legacy`);
  await legacyResponse.text();
  const legacyBadMs = performance.now() - legacyStarted;
  console.log(`legacy uncapped call to the 1900ms bad provider: ${legacyBadMs.toFixed(1)}ms`);

  const registry = createLocalTailRegistry(localProviders);
  const requests = 1000;
  const tail = await runRoutedRequests(registry, requests);
  console.log(`fixed routing requests=${requests} latency ms: median=${tail.latency.median.toFixed(2)} p95=${tail.latency.p95.toFixed(2)} p99=${tail.latency.p99.toFixed(2)} max=${tail.latency.max.toFixed(2)}`);
  console.log(`selection counts: ${JSON.stringify(tail.selectedCounts)}`);

  assertBudget('fixed routing P99 <= 900ms', tail.latency.p99 <= 900, `${tail.latency.p99.toFixed(1)}ms`);
  assertBudget('bad east remains excluded', tail.selectedCounts.east === undefined, JSON.stringify(tail.selectedCounts));
  assertBudget('both healthy providers receive traffic',
    (tail.selectedCounts.north ?? 0) > 0 && (tail.selectedCounts.south ?? 0) > 0,
    JSON.stringify(tail.selectedCounts));
  assertBudget('legacy bad call reproduces the ~1900ms tail', legacyBadMs >= 1800, `${legacyBadMs.toFixed(1)}ms`);
} finally {
  await closeProviders(localProviders);
}

if (failures.length > 0) {
  console.log(`BENCH FAIL: ${failures.join(' | ')}`);
  process.exit(1);
}
console.log('BENCH OK');
