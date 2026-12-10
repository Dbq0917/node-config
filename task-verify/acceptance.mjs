#!/usr/bin/env node

import { Util } from '../lib/util.js';
import {
  GrayRoutingConfigurationError,
  createGrayRoutingRegistry,
  normalizeProvider,
  reconcileConfigSources,
} from '../lib/gray-routing.js';
import {
  baselineProviders,
  closeProviders,
  createLocalTailRegistry,
  eastOnlyOverride,
  measureFixtureLoad,
  runRoutedRequests,
  startJsonProvider,
} from './gray-routing-verify.mjs';

const checks = [];

function check(name, condition, detail = '') {
  checks.push({ name, ok: Boolean(condition), detail });
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${name}${detail ? `  -- ${detail}` : ''}`);
}

function expectIssue(name, fn, pattern) {
  try {
    fn();
  } catch (error) {
    const details = [error.message, ...(error.issues ?? [])].join('\n');
    const matches = error instanceof GrayRoutingConfigurationError && pattern.test(details);
    check(name, matches, error.message);
    return;
  }
  check(name, false, 'expected GrayRoutingConfigurationError');
}

function assertSameCohort(registry, expectedIds) {
  check(
    `cohort contains exactly ${expectedIds.join(', ')}`,
    registry.providers.map((provider) => provider.id).join(',') === expectedIds.join(','),
    registry.providers.map((provider) => provider.id).join(','),
  );

  for (const provider of registry.providers) {
    const complete = ['id', 'weight', 'timeoutMs', 'address'].every((field) => provider[field] !== undefined
      && provider[field] !== null && provider[field] !== '');
    check(`${provider.id} has id, weight, timeoutMs, and address`, complete, JSON.stringify(provider));
  }
}

async function main() {
  const legacyMerged = Util.extendDeep(
    {},
    { grayRouting: { providers: baselineProviders } },
    { grayRouting: { providers: eastOnlyOverride } },
  );
  check(
    'reproduces the old array replacement: only east survives',
    legacyMerged.grayRouting.providers.length === 1
      && legacyMerged.grayRouting.providers[0].id === 'east',
    `count=${legacyMerged.grayRouting.providers.length}`,
  );

  let legacyAddressError = false;
  try {
    normalizeProvider(legacyMerged.grayRouting.providers[0]);
  } catch (error) {
    legacyAddressError = error.issues.some((issue) => /address/.test(issue));
  }
  check('reproduces the silent missing-address failure', legacyAddressError);

  const sources = [
    { name: 'default.json', parsed: { grayRouting: { providers: baselineProviders } } },
    { name: 'staging.json', parsed: { grayRouting: { providers: eastOnlyOverride } } },
  ];

  process.env.GRAY_ROUTING_DISABLED_IDS = 'east';
  const sourceRegistry = reconcileConfigSources(sources);
  delete process.env.GRAY_ROUTING_DISABLED_IDS;

  assertSameCohort(sourceRegistry, ['east', 'north', 'south']);
  check(
    'east override patches weight/timeout while retaining its baseline address',
    sourceRegistry.providers[0].weight === 55
      && sourceRegistry.providers[0].timeoutMs === 250
      && sourceRegistry.providers[0].address === baselineProviders[0].address,
    JSON.stringify(sourceRegistry.providers[0]),
  );
  check(
    'emergency exclusion keeps all records and filters only active routing',
    sourceRegistry.disabledIds.join(',') === 'east'
      && sourceRegistry.activeProviders.map((provider) => provider.id).join(',') === 'north,south',
    `disabled=${sourceRegistry.disabledIds.join(',')} active=${sourceRegistry.activeProviders.map((p) => p.id).join(',')}`,
  );

  const fixtureRegistry = reconcileConfigSources([
    { name: 'default.json', parsed: { grayRouting: { providers: baselineProviders } } },
    { name: 'staging.json', parsed: { grayRouting: { providers: eastOnlyOverride } } },
  ]);
  check('source-layer reconciliation is independent of process env', fixtureRegistry.providers.length === 3);

  expectIssue('missing id is rejected', () => normalizeProvider({
    weight: 1, timeoutMs: 100, address: 'http://example.test',
  }), /id\/编号/);
  expectIssue('missing weight is rejected', () => normalizeProvider({
    id: 'east', timeoutMs: 100, address: 'http://example.test',
  }), /weight\/权重/);
  expectIssue('missing timeout is rejected', () => normalizeProvider({
    id: 'east', weight: 1, address: 'http://example.test',
  }), /timeout\/超时/);
  expectIssue('missing address is rejected', () => normalizeProvider({
    id: 'east', weight: 1, timeoutMs: 100, address: '',
  }), /address/);
  expectIssue('unknown emergency exclusion is rejected', () => createGrayRoutingRegistry({
    baseline: baselineProviders,
    disabledIds: 'east,bad-id',
  }), /Cannot disable unknown gray routing provider: bad-id/);

  const loadStats = measureFixtureLoad(51);
  console.log(`load+check samples ms: min=${loadStats.min.toFixed(3)} median=${loadStats.median.toFixed(3)} p95=${loadStats.p95.toFixed(3)} max=${loadStats.max.toFixed(3)}`);
  check('load plus four-field reconciliation median is within 8ms', loadStats.median <= 8, `${loadStats.median.toFixed(3)}ms`);
  check('load plus four-field reconciliation p95 is within 8ms', loadStats.p95 <= 8, `${loadStats.p95.toFixed(3)}ms`);

  const eastBad = await startJsonProvider({ delayMs: 1900 });
  eastBad.id = 'east';
  const northHealthy = await startJsonProvider({ delayMs: 2 });
  northHealthy.id = 'north';
  const southHealthy = await startJsonProvider({ delayMs: 2 });
  southHealthy.id = 'south';
  const localProviders = [eastBad, northHealthy, southHealthy];

  try {
    const tailRegistry = createLocalTailRegistry(localProviders);
    const requests = 240;
    const tail = await runRoutedRequests(tailRegistry, requests);
    console.log(`routed ${requests} requests latency ms: median=${tail.latency.median.toFixed(2)} p95=${tail.latency.p95.toFixed(2)} p99=${tail.latency.p99.toFixed(2)} max=${tail.latency.max.toFixed(2)}`);
    console.log(`selection counts: ${JSON.stringify(tail.selectedCounts)}`);

    check('P99 tail is restored below 900ms after excluding the bad east provider', tail.latency.p99 <= 900, `${tail.latency.p99.toFixed(1)}ms`);
    check('the excluded 1900ms east provider receives no traffic', tail.selectedCounts.east === undefined, JSON.stringify(tail.selectedCounts));
    check('both remaining providers carry traffic', (tail.selectedCounts.north ?? 0) > 0 && (tail.selectedCounts.south ?? 0) > 0, JSON.stringify(tail.selectedCounts));
  } finally {
    await closeProviders(localProviders);
  }

  const failed = checks.filter((entry) => !entry.ok);
  console.log(`\nSUMMARY ${checks.length - failed.length}/${checks.length} checks passed`);
  if (failed.length > 0) {
    console.log(`FAILED: ${failed.map((entry) => entry.name).join(' | ')}`);
    process.exitCode = 1;
    return;
  }
  console.log('ACCEPTANCE OK');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
