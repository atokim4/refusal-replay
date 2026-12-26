// Structured outputs: what the request asks for, sample values that fit it, and the cut-off versions of them.

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);

export type SchemaAsk = {
  /** Schema of `output_config.format` (or the deprecated `output_format`). */
  format: Json | null;
  /** Client tools sent with `strict: true`, in request order. */
  strictTools: { name: string; schema: Json }[];
};

export function readSchemaAsk(body: Json): SchemaAsk {
  const raw = isObj(body.output_config) && isObj(body.output_config.format) ? body.output_config.format : body.output_format;
  const format = isObj(raw) && raw.type === 'json_schema' && isObj(raw.schema) ? raw.schema : null;
  const strictTools = (Array.isArray(body.tools) ? body.tools : [])
    .filter((t): t is Json => isObj(t) && t.strict === true && typeof t.name === 'string')
    .map((t) => ({ name: t.name as string, schema: isObj(t.input_schema) ? t.input_schema : {} }));
  return { format, strictTools };
}

/** S8: every model later than Claude 5.5 can return the stop reason; 5.5 and earlier never do. */
export function canFailSchema(model: string): boolean {
  const v = /claude-(?:[a-z]+-)?(\d+)(?:-(\d{1,2}))?(?:-|$)/.exec(model);
  if (!v) return false;
  const [major, minor] = [Number(v[1]), Number(v[2] ?? 0)];
  return major > 5 || (major === 5 && minor > 5);
}

/** A small value that fits the schema: enough for a client's own parser to accept. Not a full JSON Schema engine. */
export function sample(schema: unknown, root: unknown = schema, depth = 0): unknown {
  if (!isObj(schema) || depth > 12) return null;
  if (typeof schema.$ref === 'string') {
    const target = schema.$ref.replace(/^#\/?/, '').split('/').filter(Boolean)
      .reduce<unknown>((at, key) => (isObj(at) ? at[key.replace(/~1/g, '/').replace(/~0/g, '~')] : undefined), root);
    return sample(target, root, depth + 1);
  }
  if ('const' in schema) return schema.const;
  if (Array.isArray(schema.enum)) return schema.enum[0];
  if (Array.isArray(schema.allOf)) {
    const parts = schema.allOf.map((s) => sample(s, root, depth + 1));
    return parts.every(isObj) ? Object.assign({}, ...parts) : parts[0];
  }
  const union = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(union)) return sample(union.find((s) => isObj(s) && s.type !== 'null') ?? union[0], root, depth + 1);
  const type = Array.isArray(schema.type) ? (schema.type.find((t) => t !== 'null') ?? 'null') : schema.type;
  if (type === 'object' || isObj(schema.properties)) {
    const props = isObj(schema.properties) ? schema.properties : {};
    return Object.fromEntries(Object.entries(props).map(([k, s]) => [k, sample(s, root, depth + 1)]));
  }
  if (type === 'array') {
    const n = typeof schema.minItems === 'number' ? Math.max(1, Math.min(schema.minItems, 5)) : 1;
    return Array.from({ length: n }, () => sample(schema.items, root, depth + 1));
  }
  if (type === 'integer' || type === 'number') return typeof schema.minimum === 'number' ? schema.minimum : 1;
  if (type === 'boolean') return true;
  if (type === 'null') return null;
  return 'sample text';
}

/** The first part of a JSON text, always too short to parse. */
export function cutJson(value: unknown): string {
  const text = JSON.stringify(value) ?? '{}';
  let cut = text.slice(0, Math.max(1, Math.floor(text.length * 0.6)));
  while (parses(cut)) cut = cut.slice(0, -1); // a bare number stays valid until nothing is left
  return cut;
}

function parses(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}
