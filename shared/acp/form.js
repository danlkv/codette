// SPDX-License-Identifier: Apache-2.0

export function choices(field) {
  const options = field.type === 'array' ? field.items : field;
  return options.oneOf ?? options.anyOf ?? options.enum?.map((value) => ({ const: value, title: value }));
}

export function validField(field, value) {
  const allowed = (v) => choices(field)?.some((option) => option.const === v);
  switch (field.type) {
    case 'string':
      return (
        typeof value === 'string' &&
        (!choices(field) || allowed(value)) &&
        [...value].length >= (field.minLength ?? 0) &&
        [...value].length <= (field.maxLength ?? Infinity)
      );
    case 'array':
      return (
        Array.isArray(value) &&
        new Set(value).size === value.length &&
        value.every(allowed) &&
        value.length >= (field.minItems ?? 0) &&
        value.length <= (field.maxItems ?? Infinity)
      );
    case 'boolean':
      return typeof value === 'boolean';
    case 'integer':
    case 'number':
      return (
        Number.isFinite(value) &&
        (field.type !== 'integer' || Number.isInteger(value)) &&
        value >= (field.minimum ?? -Infinity) &&
        value <= (field.maximum ?? Infinity)
      );
    default:
      return false;
  }
}

export function validForm({ properties, required }, content) {
  return (
    content != null &&
    typeof content === 'object' &&
    !Array.isArray(content) &&
    (required ?? []).every((key) => Object.hasOwn(content, key)) &&
    Object.entries(content).every(
      ([key, value]) => Object.hasOwn(properties, key) && validField(properties[key], value),
    )
  );
}
