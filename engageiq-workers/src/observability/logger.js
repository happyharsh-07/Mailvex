function serializeValue(val) {
  if (val instanceof Error) {
    return {
      message: val.message,
      name: val.name,
      ...(val.code !== undefined ? { code: val.code } : {}),
    };
  }
  return val;
}

function sanitizeFields(fields) {
  if (!fields || typeof fields !== 'object') {
    return {};
  }
  const out = {};
  for (const [k, v] of Object.entries(fields)) {
    if (v !== undefined) {
      out[k] = serializeValue(v);
    }
  }
  return out;
}

/**
 * Creates a structured JSON logger with Zap-compatible `.with(bindings)` semantics.
 * @param {Record<string, unknown>} [bindings={}]
 * @param {{ level?: string, silent?: boolean, stream?: { write: (s: string) => void } }} [options={}]
 */
export function createLogger(bindings = {}, options = {}) {
  const levels = { debug: 10, info: 20, warn: 30, error: 40, fatal: 50 };
  const minLevel = levels[options.level ?? process.env.LOG_LEVEL ?? 'info'] ?? levels.info;
  const silent = Boolean(options.silent);
  const stream = options.stream ?? process.stdout;

  function emit(level, msg, fields) {
    if (silent || levels[level] < minLevel) {
      return;
    }
    const entry = {
      level,
      ts: new Date().toISOString(),
      msg,
      ...bindings,
      ...sanitizeFields(fields),
    };
    stream.write(`${JSON.stringify(entry)}\n`);
  }

  return {
    debug(msg, fields) {
      emit('debug', msg, fields);
    },
    info(msg, fields) {
      emit('info', msg, fields);
    },
    warn(msg, fields) {
      emit('warn', msg, fields);
    },
    error(msg, fields) {
      emit('error', msg, fields);
    },
    fatal(msg, fields) {
      emit('fatal', msg, fields);
    },
    with(extraBindings) {
      return createLogger({ ...bindings, ...sanitizeFields(extraBindings) }, options);
    },
  };
}

/**
 * Silent logger for unit tests.
 */
export function createNoopLogger() {
  return createLogger({}, { silent: true });
}
