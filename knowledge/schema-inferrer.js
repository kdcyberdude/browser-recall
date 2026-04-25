/**
 * knowledge/schema-inferrer.js
 *
 * Lightweight JSON Schema inference with union/merge semantics.
 *
 * On each new API response, the schema for that endpoint is updated by
 * merging (union) the new shape into the existing schema. The result grows
 * more complete over time as more responses are observed.
 *
 * No external dependencies — pure JS, ~120 lines.
 */

/**
 * Infer a JSON Schema object from an arbitrary value.
 * The schema uses a simplified subset: type, properties, items, required.
 *
 * @param {*} val
 * @param {number} [depth=0]
 * @param {number} [maxDepth=6]
 * @returns {object}  JSON Schema fragment
 */
export function inferSchema(val, depth = 0, maxDepth = 6) {
  if (val === null) return { type: 'null' };
  if (val === undefined) return {};

  const t = typeof val;

  if (t === 'boolean') return { type: 'boolean' };
  if (t === 'number') {
    return Number.isInteger(val) ? { type: 'integer' } : { type: 'number' };
  }
  if (t === 'string') {
    const s = { type: 'string' };
    if (val.length > 0 && /^\d{4}-\d{2}-\d{2}/.test(val)) s.format = 'date-time';
    return s;
  }

  if (depth >= maxDepth) {
    if (Array.isArray(val)) return { type: 'array' };
    return { type: 'object' };
  }

  if (Array.isArray(val)) {
    if (val.length === 0) return { type: 'array', items: {} };
    // Infer schema from first element; union with rest
    let itemSchema = inferSchema(val[0], depth + 1, maxDepth);
    for (let i = 1; i < Math.min(val.length, 5); i++) {
      itemSchema = mergeSchemas(itemSchema, inferSchema(val[i], depth + 1, maxDepth));
    }
    return { type: 'array', items: itemSchema };
  }

  if (t === 'object') {
    const props = {};
    const required = [];
    for (const [k, v] of Object.entries(val)) {
      props[k] = inferSchema(v, depth + 1, maxDepth);
      if (v !== null && v !== undefined) required.push(k);
    }
    const schema = { type: 'object', properties: props };
    if (required.length > 0) schema.required = required;
    return schema;
  }

  return {};
}

/**
 * Merge (union) two JSON Schema objects. The result accepts values valid
 * under either schema — used to accumulate knowledge from multiple responses.
 *
 * @param {object} a  existing schema
 * @param {object} b  new schema to merge in
 * @returns {object}  merged schema
 */
export function mergeSchemas(a, b) {
  if (!a || Object.keys(a).length === 0) return b ?? {};
  if (!b || Object.keys(b).length === 0) return a;

  // If types differ, use anyOf (simplified: just keep 'a' for brevity,
  // but flag that multiple types were seen)
  if (a.type !== b.type) {
    if (a.anyOf) {
      // Extend existing anyOf
      const types = a.anyOf.map((s) => s.type).filter(Boolean);
      if (!types.includes(b.type)) {
        return { anyOf: [...a.anyOf, b] };
      }
      return a;
    }
    return { anyOf: [a, b] };
  }

  if (a.type === 'object') {
    const allKeys = new Set([
      ...Object.keys(a.properties ?? {}),
      ...Object.keys(b.properties ?? {}),
    ]);
    const props = {};
    for (const k of allKeys) {
      const aProp = a.properties?.[k];
      const bProp = b.properties?.[k];
      if (aProp && bProp) {
        props[k] = mergeSchemas(aProp, bProp);
      } else {
        props[k] = aProp ?? bProp;
      }
    }
    // Required: only keys present as required in both
    const aReq = new Set(a.required ?? []);
    const bReq = new Set(b.required ?? []);
    const required = [...aReq].filter((k) => bReq.has(k));
    const merged = { type: 'object', properties: props };
    if (required.length > 0) merged.required = required;
    return merged;
  }

  if (a.type === 'array') {
    return {
      type: 'array',
      items: mergeSchemas(a.items ?? {}, b.items ?? {}),
    };
  }

  // Scalar types: return as-is (same type)
  return a;
}

/**
 * Parse JSON body and infer schema. Returns null if body is not valid JSON.
 *
 * @param {string|null|undefined} body
 * @param {number} [maxDepth=6]
 * @returns {object|null}
 */
export function inferSchemaFromBody(body, maxDepth = 6) {
  if (!body) return null;
  let parsed;
  try { parsed = JSON.parse(body); } catch { return null; }
  return inferSchema(parsed, 0, maxDepth);
}

/**
 * Merge a new body string into an existing serialized schema string.
 * Returns the new serialized schema string.
 *
 * @param {string|null} existingSchemaJson  existing serialized JSON Schema
 * @param {string|null} newBody             new response body to merge
 * @param {number} [maxDepth=6]
 * @returns {string|null}  updated serialized schema
 */
export function mergeBodyIntoSchema(existingSchemaJson, newBody, maxDepth = 6) {
  const newSchema = inferSchemaFromBody(newBody, maxDepth);
  if (!newSchema) return existingSchemaJson;

  let existing = null;
  if (existingSchemaJson) {
    try { existing = JSON.parse(existingSchemaJson); } catch { /* ignore */ }
  }

  const merged = mergeSchemas(existing ?? {}, newSchema);
  return JSON.stringify(merged);
}

/**
 * Detect the auth pattern from request headers.
 *
 * @param {string|null} headersJson  JSON-serialized request headers object
 * @returns {'bearer'|'api-key'|'cookie'|'basic'|'none'}
 */
export function detectAuthPattern(headersJson) {
  if (!headersJson) return 'none';
  let headers;
  try { headers = JSON.parse(headersJson); } catch { return 'none'; }

  const lower = {};
  for (const [k, v] of Object.entries(headers)) {
    lower[k.toLowerCase()] = String(v).toLowerCase();
  }

  const auth = lower['authorization'] ?? '';
  if (auth.startsWith('bearer ')) return 'bearer';
  if (auth.startsWith('basic ')) return 'basic';
  if (auth.startsWith('token ') || auth.length > 20) return 'api-key';

  const apiKey = lower['x-api-key'] ?? lower['api-key'] ?? lower['x-auth-token'] ?? '';
  if (apiKey) return 'api-key';

  const cookie = lower['cookie'] ?? '';
  if (cookie) return 'cookie';

  return 'none';
}
