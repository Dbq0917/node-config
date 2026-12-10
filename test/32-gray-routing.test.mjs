import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  GrayRoutingConfigurationError,
  createGrayRoutingRegistry,
  createWeightedSelector,
  normalizeProvider,
  reconcileConfigSources,
  routeGrayRequest,
} from '../lib/gray-routing.js';
import { requireUncached } from './_utils/requireUncached.mjs';

const here = Path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = Path.join(here, '..', 'task-verify', 'fixtures', 'gray-config');

const normalizedAddress = (value) => new URL(value).toString();
const east = Object.freeze({
  id: 'east',
  weight: 40,
  timeoutMs: 300,
  address: normalizedAddress('http://gray-east.example:8081'),
});
const north = Object.freeze({
  id: 'north',
  weight: 35,
  timeoutMs: 400,
  address: normalizedAddress('http://gray-north.example:8082'),
});
const south = Object.freeze({
  id: 'south',
  weight: 25,
  timeoutMs: 500,
  address: normalizedAddress('http://gray-south.example:8083'),
});

function assertGrayIssue(fn, pattern) {
  try {
    fn();
  } catch (error) {
    assert.equal(error.name, 'GrayRoutingConfigurationError');
    assert.ok(error.issues.some((issue) => pattern.test(issue)), `expected ${pattern} in ${error.issues.join('; ')}`);
    return;
  }
  assert.fail(`expected GrayRoutingConfigurationError matching ${pattern}`);
}
const baseline = [east, north, south];

function seededRandom(seed = 20261211) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

describe('gray routing provider registry', () => {
  it('keeps all three baseline providers when an override only patches east', () => {
    const registry = createGrayRoutingRegistry({
      layers: [
        baseline,
        [{ id: 'east', weight: 55, timeoutMs: 250 }],
      ],
    });

    assert.deepEqual(registry.providers.map((provider) => provider.id), ['east', 'north', 'south']);
    assert.equal(registry.providers[0].weight, 55);
    assert.equal(registry.providers[0].timeoutMs, 250);
    assert.equal(registry.providers[0].address, east.address);
    assert.deepEqual(registry.providers[1], north);
    assert.deepEqual(registry.providers[2], south);
  });

  it('merges keyed object overrides instead of replacing the cohort', () => {
    const registry = createGrayRoutingRegistry({
      layers: [
        baseline,
        { east: { weight: 45 }, north: { timeoutMs: 350 } },
      ],
    });

    assert.equal(registry.providers[0].weight, 45);
    assert.equal(registry.providers[0].timeoutMs, 300);
    assert.equal(registry.providers[1].timeoutMs, 350);
    assert.equal(registry.providers[1].weight, 35);
    assert.equal(registry.providers[2].address, south.address);
  });

  it('requires id, weight, timeout, and address on every final provider', () => {
    const cases = [
      ['id', { weight: 1, timeoutMs: 100, address: 'http://example.test' }, /id\/编号/],
      ['weight', { id: 'east', timeoutMs: 100, address: 'http://example.test' }, /weight\/权重/],
      ['timeoutMs', { id: 'east', weight: 1, address: 'http://example.test' }, /timeout\/超时/],
      ['address', { id: 'east', weight: 1, timeoutMs: 100 }, /address\/地址/],
    ];

    for (const [field, record, pattern] of cases) {
      assert.throws(
        () => normalizeProvider(record),
        GrayRoutingConfigurationError,
        `missing ${field} must fail loudly`,
      );
      try {
        normalizeProvider(record);
      } catch (error) {
        assert.ok(error.issues.some((issue) => pattern.test(issue)), `expected ${pattern} in ${error.issues.join('; ')}`);
      }
    }
  });

  it('rejects empty or non-http addresses instead of routing to an empty address', () => {
    assertGrayIssue(() => normalizeProvider({
      id: 'east', weight: 1, timeoutMs: 100, address: '   ',
    }), /address is required/);

    assertGrayIssue(() => normalizeProvider({
      id: 'east', weight: 1, timeoutMs: 100, address: 'not-a-url',
    }), /valid URL/);

    assertGrayIssue(() => normalizeProvider({
      id: 'east', weight: 1, timeoutMs: 100, address: 'ftp://example.test',
    }), /http or https/);
  });

  it('rejects duplicate ids and unknown override ids', () => {
    assert.throws(() => createGrayRoutingRegistry({
      baseline: [east, { ...north, id: 'east' }],
    }), /Duplicate gray routing provider id: east/);

    assert.throws(() => createGrayRoutingRegistry({
      layers: [baseline, [{ id: 'unknown', weight: 1, timeoutMs: 100, address: 'http://x.test' }]],
    }), /outside the required three-provider cohort/);
  });

  it('applies an emergency environment exclusion as a routing gate, not an array replacement', () => {
    const registry = createGrayRoutingRegistry({
      layers: [baseline, [{ id: 'east', weight: 55, timeoutMs: 250 }]],
      disabledIds: '["east"]',
    });

    assert.equal(registry.providers.length, 3);
    assert.deepEqual(registry.disabledIds, ['east']);
    assert.deepEqual(registry.activeProviders.map((provider) => provider.id), ['north', 'south']);

    const selector = createWeightedSelector(registry.activeProviders, { random: () => 0 });
    assert.equal(selector().id, 'north');

    const lastSelector = createWeightedSelector(registry.activeProviders, { random: () => 0.999999 });
    assert.equal(lastSelector().id, 'south');
  });

  it('rejects an unknown exclusion and refuses to disable every provider', () => {
    assert.throws(() => createGrayRoutingRegistry({
      baseline,
      disabledIds: 'east,ghost',
    }), /Cannot disable unknown gray routing provider: ghost/);

    assert.throws(() => createGrayRoutingRegistry({
      baseline,
      disabledIds: ['east', 'north', 'south'],
    }), /At least one gray routing provider must remain active/);
  });

  it('distributes selections according to weights', () => {
    const selector = createWeightedSelector(baseline, { random: seededRandom() });
    const counts = { east: 0, north: 0, south: 0 };
    const total = 12000;

    for (let index = 0; index < total; index += 1) {
      counts[selector().id] += 1;
    }

    assert.ok(Math.abs(counts.east / total - 0.4) < 0.02, `east ratio ${counts.east / total}`);
    assert.ok(Math.abs(counts.north / total - 0.35) < 0.02, `north ratio ${counts.north / total}`);
    assert.ok(Math.abs(counts.south / total - 0.25) < 0.02, `south ratio ${counts.south / total}`);
  });

  it('fails over from a timed-out primary provider to the next active provider', async () => {
    const slowEast = normalizeProvider({
      id: 'east', weight: 1, timeoutMs: 20, address: 'http://127.0.0.1:1',
    });
    const healthyNorth = normalizeProvider({
      id: 'north', weight: 1, timeoutMs: 100, address: 'http://127.0.0.1:2',
    });

    const send = async (request, { signal }) => {
      if (request.provider.id === 'east') {
        await new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => {
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          }, { once: true });
        });
      }
      return { ok: true, status: 200 };
    };

    const result = await routeGrayRequest(
      { activeProviders: [slowEast, healthyNorth] },
      { path: '/ping' },
      { send, random: () => 0 },
    );

    assert.equal(result.provider.id, 'north');
    assert.equal(result.attempts[0].id, 'east');
    assert.equal(result.attempts[0].error, 'timeout');
    assert.ok(result.elapsedMs < 200);
  });
});

describe('node-config source layering', () => {
  const originalEnv = {
    NODE_CONFIG_DIR: process.env.NODE_CONFIG_DIR,
    NODE_ENV: process.env.NODE_ENV,
    NODE_CONFIG: process.env.NODE_CONFIG,
    GRAY_ROUTING_DISABLED_IDS: process.env.GRAY_ROUTING_DISABLED_IDS,
  };

  before(() => {
    process.env.NODE_CONFIG_DIR = fixtureDir;
    process.env.NODE_ENV = 'staging';
    delete process.env.NODE_CONFIG;
    delete process.env.GRAY_ROUTING_DISABLED_IDS;
  });

  after(() => {
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('recovers all three complete providers from node-config source layers', async () => {
    const config = await requireUncached('./lib/config.mjs');

    assert.equal(config.get('grayRouting.providers').length, 1);
    assert.equal(config.get('grayRouting.providers')[0].id, 'east');
    assert.equal(config.get('grayRouting.providers')[0].address, undefined);

    const registry = reconcileConfigSources(config.util.getConfigSources());

    assert.deepEqual(registry.providers.map((provider) => provider.id), ['east', 'north', 'south']);
    assert.equal(registry.providers[0].address, 'http://gray-east.local:8081/');
    assert.equal(registry.providers[0].weight, 55);
    assert.equal(registry.providers[0].timeoutMs, 250);
    assert.equal(registry.providers[1].address, 'http://gray-north.local:8082/');
    assert.equal(registry.providers[1].weight, north.weight);
    assert.equal(registry.providers[1].timeoutMs, north.timeoutMs);
    assert.equal(registry.providers[2].address, 'http://gray-south.local:8083/');
    assert.equal(registry.providers[2].weight, south.weight);
    assert.equal(registry.providers[2].timeoutMs, south.timeoutMs);
  });

  it('uses the node-config environment mapping as a selective exclusion gate', async () => {
    process.env.GRAY_ROUTING_DISABLED_IDS = JSON.stringify(['east']);
    const config = await requireUncached('./lib/config.mjs');

    assert.deepEqual(config.get('grayRouting.disabledIds'), ['east']);

    const registry = reconcileConfigSources(config.util.getConfigSources(), {
      disabledIds: config.get('grayRouting.disabledIds'),
    });

    assert.equal(registry.providers.length, 3);
    assert.deepEqual(registry.activeProviders.map((provider) => provider.id), ['north', 'south']);
  });
});
