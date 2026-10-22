export function parseFilterTree(data) {
  if (data === null || data === undefined) {
    return null;
  }
  if (typeof data === 'string' || Buffer.isBuffer(data)) {
    const s = data.toString('utf8').trim();
    if (!s || s === '{}' || s === 'null') {
      return null;
    }
    try {
      const parsed = JSON.parse(s);
      if (!parsed || (typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length === 0)) {
        return null;
      }
      return parsed;
    } catch (err) {
      throw new Error(`parse filter tree: ${err.message}`, { cause: err });
    }
  }
  if (typeof data === 'object') {
    if (Object.keys(data).length === 0) {
      return null;
    }
    return data;
  }
  throw new Error('parse filter tree: unsupported format');
}

function extractJsonbField(data, key) {
  if (!data) return undefined;
  let obj = data;
  if (typeof data === 'string' || Buffer.isBuffer(data)) {
    const s = data.toString('utf8').trim();
    if (!s) return undefined;
    try {
      obj = JSON.parse(s);
    } catch {
      return undefined;
    }
  }
  if (!obj || typeof obj !== 'object') return undefined;

  const dotIdx = key.indexOf('.');
  if (dotIdx === -1) {
    return obj[key];
  }

  const head = key.slice(0, dotIdx);
  const rest = key.slice(dotIdx + 1);
  const sub = obj[head];
  if (!sub || typeof sub !== 'object') {
    return undefined;
  }
  if (Object.prototype.hasOwnProperty.call(sub, rest)) {
    return sub[rest];
  }
  return extractJsonbField(sub, rest);
}

function extractField(ct, field) {
  switch (field) {
    case 'email':
      return ct.email ?? '';
    case 'first_name':
    case 'firstName':
      return ct.firstName ?? '';
    case 'last_name':
    case 'lastName':
      return ct.lastName ?? '';
    case 'phone':
      return ct.phone ?? '';
    case 'lifecycle_stage':
    case 'lifecycleStage':
      return ct.lifecycleStage ?? '';
    case 'lead_score':
    case 'leadScore':
      return ct.leadScore ?? 0;
    case 'created_at':
    case 'createdAt':
      if (ct.createdAt instanceof Date) {
        return ct.createdAt.toISOString();
      }
      return ct.createdAt ?? '';
    default:
      if (field.startsWith('properties.')) {
        return extractJsonbField(ct.properties, field.slice('properties.'.length));
      }
      return undefined;
  }
}

function compareEqual(a, b) {
  return String(a) === String(b);
}

function compareContains(a, b) {
  return String(a).toLowerCase().includes(String(b).toLowerCase());
}

function compareStartsWith(a, b) {
  return String(a).toLowerCase().startsWith(String(b).toLowerCase());
}

function compareEndsWith(a, b) {
  return String(a).toLowerCase().endsWith(String(b).toLowerCase());
}

function toFiniteNumber(v) {
  if (typeof v === 'number') {
    return Number.isFinite(v) ? v : NaN;
  }
  if (typeof v === 'string' && v.trim() !== '') {
    return Number(v);
  }
  return NaN;
}

function compareNumeric(a, b, op) {
  const fa = toFiniteNumber(a);
  if (!Number.isFinite(fa)) {
    return false;
  }
  const fb = toFiniteNumber(b);
  if (!Number.isFinite(fb)) {
    throw new Error(`numeric comparison: invalid value ${String(b)}`);
  }
  if (op === '>') return fa > fb;
  if (op === '<') return fa < fb;
  return false;
}

function compareIn(a, b) {
  if (!Array.isArray(b)) {
    return compareEqual(a, b);
  }
  const aStr = String(a);
  return b.some((item) => String(item) === aStr);
}

export class Evaluator {
  /**
   * @param {{ contactHasPerformedEvent: (workspaceId: string, contactId: string, eventName: string) => Promise<boolean> }} events
   */
  constructor(events) {
    this.events = events;
  }

  async matches(workspaceId, ct, tree) {
    if (!tree) {
      return true;
    }
    return this.eval(workspaceId, ct, tree);
  }

  async eval(workspaceId, ct, node) {
    if (Array.isArray(node.rules) && node.rules.length > 0) {
      return this.evalLogic(workspaceId, ct, node);
    }

    if (typeof node.field === 'string' && node.field.startsWith('event:')) {
      const eventName = node.field.slice('event:'.length);
      if (node.operator === 'exists') {
        return this.events.contactHasPerformedEvent(workspaceId, ct.id, eventName);
      }
      if (node.operator === 'not_exists') {
        const ok = await this.events.contactHasPerformedEvent(workspaceId, ct.id, eventName);
        return !ok;
      }
      if (node.operator === 'occurred_within_days') {
        return this.events.contactHasPerformedEvent(workspaceId, ct.id, eventName);
      }
      return false;
    }

    return this.evalCondition(ct, node);
  }

  async evalLogic(workspaceId, ct, node) {
    if (!node.rules || node.rules.length === 0) {
      return true;
    }
    const op = String(node.operator ?? '').toUpperCase();
    if (op === 'AND') {
      for (const child of node.rules) {
        const ok = await this.eval(workspaceId, ct, child);
        if (!ok) return false;
      }
      return true;
    }
    if (op === 'OR') {
      for (const child of node.rules) {
        const ok = await this.eval(workspaceId, ct, child);
        if (ok) return true;
      }
      return false;
    }
    throw new Error(`unknown logic operator: "${node.operator}"`);
  }

  evalCondition(ct, node) {
    const fieldVal = extractField(ct, node.field ?? '');

    if (node.operator === 'exists') {
      return fieldVal !== null && fieldVal !== undefined && String(fieldVal) !== '';
    }
    if (node.operator === 'not_exists') {
      return fieldVal === null || fieldVal === undefined || String(fieldVal) === '';
    }

    if (fieldVal === null || fieldVal === undefined) {
      return false;
    }

    switch (node.operator) {
      case 'equals':
        return compareEqual(fieldVal, node.value);
      case 'not_equals':
        return !compareEqual(fieldVal, node.value);
      case 'contains':
        return compareContains(fieldVal, node.value);
      case 'starts_with':
        return compareStartsWith(fieldVal, node.value);
      case 'ends_with':
        return compareEndsWith(fieldVal, node.value);
      case 'greater_than':
        return compareNumeric(fieldVal, node.value, '>');
      case 'less_than':
        return compareNumeric(fieldVal, node.value, '<');
      case 'in':
        return compareIn(fieldVal, node.value);
      case 'not_in':
        return !compareIn(fieldVal, node.value);
      default:
        throw new Error(`unknown operator: "${node.operator}"`);
    }
  }
}
