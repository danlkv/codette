// SPDX-License-Identifier: Apache-2.0
import { choices, validField } from '../shared/acp/form.js';

// Drafts are local to this terminal. Only a complete form goes to the mux.
export function formDraft({ id, message, requestedSchema }) {
  const { properties, required = [] } = requestedSchema;
  const fields = Object.entries(properties);
  const content = Object.create(null);
  const command = '/answer ' + id + ' ';
  let index = 0;

  function current() {
    const [key, field] = fields[index] ?? [];
    // Claude pairs a select with an optional free-text field for "Other".
    const other = fields[index + 1];
    const custom =
      choices(field ?? {}) &&
      other?.[0] === key + '_custom' &&
      other[1].type === 'string' &&
      !required?.includes(other[0]) &&
      !required?.includes(key);
    return { key, field, custom };
  }

  function show(line) {
    const { key, field, custom } = current();
    line('Question ' + id + ' · ' + message);
    if (!field) {
      line('  ' + command + 'yes to confirm');
    } else {
      line(field.title ?? key);
      if (field.description) line(field.description);
      const options = choices(field);
      if (options) {
        options.forEach((o, i) =>
          line('  ' + command + (i + 1) + '   ' + o.title + (o.description ? ' — ' + o.description : '')),
        );
        if (field.type === 'array') line('  Select one or more by number, separated by commas.');
        if (custom) line('  ' + command + 'other YOUR ANSWER');
      } else {
        line('  ' + command + (field.type === 'boolean' ? 'true|false' : field.type.toUpperCase()));
      }
      if (!required?.includes(key) && fields.length > index + (custom ? 2 : 1))
        line('  ' + command + '- to skip this field');
    }
    line('  /decline ' + id + ' to skip the form');
  }

  function answer(input) {
    const { key, field, custom } = current();
    if (!field) {
      if (input !== 'yes') throw new Error('Type ' + command + 'yes to confirm.');
    } else if (input === '-' && !required?.includes(key)) {
      // Omit this field.
    } else if (custom && /^other\s+\S/.test(input)) {
      content[key + '_custom'] = input.replace(/^other\s+/, '');
    } else {
      const options = choices(field);
      let value = input;
      if (options) {
        const pick = (n) => (/^\d+$/.test(n) ? options[Number(n) - 1]?.const : undefined);
        value = field.type === 'array' ? input.split(/\s*,\s*/).map(pick) : pick(input);
      } else if (field.type === 'boolean') {
        value = input === 'true' ? true : input === 'false' ? false : undefined;
      } else if (field.type === 'number' || field.type === 'integer') {
        value = Number(input);
      }
      if (!validField(field, value)) throw new Error('Invalid answer. Type /pending to see choices.');
      content[key] = value;
    }
    index += custom ? 2 : 1;
    if (index >= fields.length) return { action: 'accept', content };
  }
  return { show, answer };
}
