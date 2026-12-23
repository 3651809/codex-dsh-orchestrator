const ENV_KEY = 'DSH_MAX_CONCURRENCY';

function requirePositiveSafeInteger(value, label) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${label} must be a positive safe integer`);
  }
  return value;
}

function parseEnvValue(raw) {
  if (typeof raw !== 'string') {
    throw new TypeError(`${ENV_KEY} must be "auto" or a positive decimal integer string`);
  }
  const value = raw.trim();
  if (value === 'auto') return 'auto';
  if (!/^\d+$/.test(value)) {
    throw new TypeError(`${ENV_KEY} must be "auto" or a positive decimal integer string`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new RangeError(`${ENV_KEY} must be a positive safe decimal integer`);
  }
  return parsed;
}

function peakLayerWidth(executionOrder) {
  if (!Array.isArray(executionOrder) || executionOrder.length === 0) {
    throw new TypeError('executionOrder must be a nonempty array of nonempty layers');
  }
  let peak = 0;
  for (const layer of executionOrder) {
    if (!Array.isArray(layer) || layer.length === 0) {
      throw new TypeError('executionOrder layers must be nonempty arrays of task IDs');
    }
    if (layer.length > peak) peak = layer.length;
  }
  return peak;
}

export function resolveConcurrency(executionOrder, requested, env = process.env) {
  let value = requested;
  if (value === undefined) {
    const rawEnv = env == null ? undefined : env[ENV_KEY];
    if (rawEnv === undefined) {
      return { maxConcurrency: peakLayerWidth(executionOrder), autoConcurrency: true };
    }
    value = parseEnvValue(rawEnv);
  }

  if (value === 'auto') {
    return { maxConcurrency: peakLayerWidth(executionOrder), autoConcurrency: true };
  }

  return {
    maxConcurrency: requirePositiveSafeInteger(value, 'concurrency'),
    autoConcurrency: false,
  };
}

export async function mapConcurrent(items, limit, fn) {
  if (!Array.isArray(items)) {
    throw new TypeError('items must be an array');
  }
  const concurrency = requirePositiveSafeInteger(limit, 'limit');
  if (typeof fn !== 'function') {
    throw new TypeError('fn must be a function');
  }

  const results = new Array(items.length);
  let nextIndex = 0;
  let failed = false;

  async function worker() {
    while (!failed) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      try {
        results[index] = await fn(items[index], index);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  }

  const workerCount = Math.min(concurrency, items.length);
  const workers = [];
  for (let i = 0; i < workerCount; i += 1) {
    workers.push(worker());
  }
  await Promise.all(workers);
  return results;
}
