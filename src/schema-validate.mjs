/**
 * Minimal JSON Schema checker for the QorHub Factory open spec.
 * Supports the subset used by docs/spec/schemas: type, required, properties,
 * additionalProperties, items, enum, const, pattern, minItems, minLength.
 */
export function validateSchema(schema, value, path = "$") {
  const errors = [];
  check(schema, value, path, errors);
  return { ok: errors.length === 0, errors };
}

function check(schema, value, path, errors) {
  if (!schema || typeof schema !== "object") return;

  if (schema.const !== undefined && value !== schema.const) {
    errors.push(`${path}: expected const ${JSON.stringify(schema.const)}`);
  }
  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${path}: expected one of ${schema.enum.join(", ")}`);
  }
  if (schema.type && !matchesType(schema.type, value)) {
    errors.push(`${path}: expected type ${schema.type}`);
    return;
  }
  if (schema.pattern && typeof value === "string" && !new RegExp(schema.pattern).test(value)) {
    errors.push(`${path}: does not match ${schema.pattern}`);
  }
  if (schema.minLength && typeof value === "string" && value.length < schema.minLength) {
    errors.push(`${path}: shorter than minLength ${schema.minLength}`);
  }
  if (schema.type === "object" || schema.properties || schema.required) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      errors.push(`${path}: expected object`);
      return;
    }
    for (const key of schema.required || []) {
      if (!(key in value)) errors.push(`${path}: missing required ${key}`);
    }
    for (const [key, child] of Object.entries(schema.properties || {})) {
      if (key in value) check(child, value[key], `${path}.${key}`, errors);
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!schema.properties || !(key in schema.properties)) {
          errors.push(`${path}: unexpected property ${key}`);
        }
      }
    } else if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
      for (const [key, child] of Object.entries(value)) {
        if (!schema.properties || !(key in schema.properties)) {
          check(schema.additionalProperties, child, `${path}.${key}`, errors);
        }
      }
    }
  }
  if (schema.type === "array" || schema.items) {
    if (!Array.isArray(value)) {
      errors.push(`${path}: expected array`);
      return;
    }
    if (schema.minItems && value.length < schema.minItems) {
      errors.push(`${path}: fewer than minItems ${schema.minItems}`);
    }
    if (schema.items) {
      value.forEach((item, index) => check(schema.items, item, `${path}[${index}]`, errors));
    }
  }
}

function matchesType(type, value) {
  if (Array.isArray(type)) return type.some((item) => matchesType(item, value));
  if (type === "object") return value !== null && typeof value === "object" && !Array.isArray(value);
  if (type === "array") return Array.isArray(value);
  if (type === "integer") return Number.isInteger(value);
  if (type === "null") return value === null;
  return typeof value === type;
}
