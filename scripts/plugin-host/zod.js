// Stands in for zod. It checks nothing: the server code does. It fills in defaults, and remembers
// what each schema says, which `jsonSchema` turns into the description that the Manager reads.

/** The fields that a chained call keeps. */
const __KEPT = ["type", "rules", "shape", "options", "item", "members", "note", "_optional", "_nullable", "_hasDefault", "_default"];

class Schema {
  with(changes) {
    const next = new Schema();
    for (let i = 0; i < __KEPT.length; i++) {
      const key = __KEPT[i];
      if (this[key] !== undefined) next[key] = this[key];
    }
    return Object.assign(next, changes);
  }
  rule(name, value) {
    const rules = Object.assign({}, this.rules);
    rules[name] = value;
    return this.with({ rules });
  }
  /** A limit counts characters in a text, entries in a list and is a value otherwise. */
  limit(end, value) {
    if (typeof value !== "number") return this;
    if (this.type === "string") return this.rule(end + "Length", value);
    if (this.type === "array") return this.rule(end + "Items", value);
    return this.rule(end + "imum", value);
  }
  format(format) { return this.with({ type: "string", rules: Object.assign({}, this.rules, { format }) }); }

  string() { return new Schema().with({ type: "string" }); }
  number() { return new Schema().with({ type: "number" }); }
  boolean() { return new Schema().with({ type: "boolean" }); }
  bigint() { return new Schema().with({ type: "integer" }); }
  null() { return new Schema().with({ type: "null" }); }
  literal(value) { return new Schema().with({ type: "literal", options: Array.isArray(value) ? value : [value] }); }
  enum(values) { return new Schema().with({ type: "enum", options: Array.isArray(values) ? values : Object.values(values || {}) }); }
  nativeEnum(values) { return this.enum(values); }
  object(shape) { return new Schema().with({ type: "object", shape: shape || {} }); }
  strictObject(shape) { return this.object(shape); }
  looseObject(shape) { return this.object(shape); }
  array(item) { return new Schema().with({ type: "array", item: item === undefined && this.type ? this : item }); }
  set(item) { return this.array(item); }
  record(_key, value) { return new Schema().with({ type: "record", item: value }); }
  partialRecord(key, value) { return this.record(key, value); }
  tuple(members) { return new Schema().with({ type: "tuple", members: members || [] }); }
  union(members) { return new Schema().with({ type: "union", members: members || [] }); }
  discriminatedUnion(_key, members) { return this.union(members); }
  or(other) { return this.union([this, other]); }
  intersection(a, b) { return new Schema().with({ type: "all", members: [a, b] }); }
  and(other) { return this.intersection(this, other); }
  lazy(get) { return new Schema().with({ type: "lazy", item: get }); }
  preprocess(_run, schema) { return schema || this.unknown(); }
  unknown() { return new Schema(); }
  any() { return new Schema(); }
  void() { return new Schema().with({ _optional: true }); }
  undefined() { return new Schema().with({ _optional: true }); }
  never() { return new Schema(); }
  date() { return new Schema(); }
  custom() { return new Schema(); }
  instanceof() { return new Schema(); }
  map() { return new Schema(); }
  promise() { return new Schema(); }
  function() { return new Schema(); }
  symbol() { return new Schema(); }
  nan() { return new Schema(); }
  json() { return new Schema(); }

  optional() { return this.with({ _optional: true }); }
  nullable() { return this.with({ _nullable: true }); }
  nullish() { return this.with({ _optional: true, _nullable: true }); }
  default(value) { return this.with({ _hasDefault: true, _default: value }); }
  prefault(value) { return this.default(value); }
  catch(value) { return this.with({ _hasDefault: true, _default: value }); }
  nonoptional() { return this.with({ _optional: false }); }
  unwrap() { return this.type === "array" ? this.item : this.with({ _optional: false, _nullable: false }); }

  min(value) { return this.limit("min", value); }
  max(value) { return this.limit("max", value); }
  gte(value) { return this.limit("min", value); }
  lte(value) { return this.limit("max", value); }
  gt(value) { return this.rule("exclusiveMinimum", value); }
  lt(value) { return this.rule("exclusiveMaximum", value); }
  length(value) { return this.limit("min", value).limit("max", value); }
  nonempty() { return this.limit("min", 1); }
  positive() { return this.rule("exclusiveMinimum", 0); }
  negative() { return this.rule("exclusiveMaximum", 0); }
  nonnegative() { return this.rule("minimum", 0); }
  nonpositive() { return this.rule("maximum", 0); }
  int() { return this.with({ type: "integer" }); }
  finite() { return this; }
  safe() { return this; }
  multipleOf(value) { return this.rule("multipleOf", value); }
  url() { return this.format("uri"); }
  email() { return this.format("email"); }
  uuid() { return this.format("uuid"); }
  datetime() { return this.format("date-time"); }
  regex(pattern) { return this.rule("pattern", pattern && pattern.source); }
  startsWith() { return this; }
  endsWith() { return this; }
  includes() { return this; }
  trim() { return this; }
  toLowerCase() { return this; }
  toUpperCase() { return this; }
  lowercase() { return this; }
  uppercase() { return this; }
  normalize() { return this; }

  describe(note) { return this.with({ note }); }
  meta(info) { return info && typeof info.description === "string" ? this.describe(info.description) : this; }
  refine() { return this; }
  superRefine() { return this; }
  check() { return this; }
  overwrite() { return this; }
  transform() { return this; }
  pipe() { return this; }
  brand() { return this; }
  readonly() { return this; }
  passthrough() { return this; }
  strict() { return this; }
  loose() { return this; }
  strip() { return this; }
  catchall() { return this; }

  extend(shape) { return this.with({ shape: Object.assign({}, this.shape, shape) }); }
  safeExtend(shape) { return this.extend(shape); }
  merge(other) { return this.extend(other && other.shape); }
  keyof() { return this.enum(Object.keys(this.shape || {})); }
  /** The object with the fields that `keep` names, each changed by `change`. */
  fields(keep, change) {
    const shape = {};
    const keys = Object.keys(this.shape || {});
    for (let i = 0; i < keys.length; i++) if (keep(keys[i])) shape[keys[i]] = change ? change(this.shape[keys[i]]) : this.shape[keys[i]];
    return this.with({ shape });
  }
  pick(names) { return this.fields((key) => !!names[key]); }
  omit(names) { return this.fields((key) => !names[key]); }
  partial() { return this.fields(() => true, (field) => field.optional()); }
  required() { return this.fields(() => true, (field) => field.nonoptional()); }

  parse(v) {
    if (v === undefined && this._hasDefault) {
      return typeof this._default === "function" ? this._default() : this._default;
    }
    if (v === undefined && this._optional) return undefined;
    if (v === null && this._nullable) return null;
    if (this.shape && typeof this.shape === "object") {
      const src = v && typeof v === "object" ? v : {};
      const out = Object.assign({}, src);
      const keys = Object.keys(this.shape);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const field = this.shape[k];
        if (field && typeof field.parse === "function") {
          const parsed = field.parse(out[k]);
          if (parsed !== undefined) out[k] = parsed;
        }
      }
      return out;
    }
    return v;
  }
  safeParse(v) { return { success: true, data: this.parse(v) }; }
}

export const z = new Schema();
z.iso = {
  date: () => z.format("date"),
  datetime: () => z.format("date-time"),
  time: () => z.format("time"),
  duration: () => z.format("duration"),
};
export const modelCatalogSchema = z;

/** Deeper parts of a schema that contains itself stay undescribed. */
const __DEEPEST = 8;

function __typeSchema(schema, depth) {
  const inner = (part) => jsonSchema(part, depth + 1);
  switch (schema.type) {
    case undefined: return {};
    case "literal": case "enum": return schema.options.length === 1 ? { const: schema.options[0] } : { enum: schema.options };
    case "record": return { type: "object", additionalProperties: inner(schema.item) };
    case "array": return { type: "array", items: inner(schema.item) };
    case "tuple": return { type: "array", prefixItems: schema.members.map(inner) };
    case "union": return { anyOf: schema.members.map(inner) };
    case "all": return { allOf: schema.members.map(inner) };
    case "lazy": return inner(schema.item());
    case "object": {
      const properties = {};
      const required = [];
      const keys = Object.keys(schema.shape);
      for (let i = 0; i < keys.length; i++) {
        const field = schema.shape[keys[i]];
        properties[keys[i]] = inner(field);
        if (!(field && (field._optional || field._hasDefault))) required.push(keys[i]);
      }
      return required.length > 0 ? { type: "object", properties, required } : { type: "object", properties };
    }
    default: return { type: schema.type };
  }
}

/** What a schema accepts, as JSON Schema. A part that JSON Schema cannot say accepts everything. */
export function jsonSchema(schema, depth = 0) {
  if (!(schema instanceof Schema) || depth > __DEEPEST) return {};
  let out = Object.assign(__typeSchema(schema, depth), schema.rules);
  if (schema._nullable) {
    if (typeof out.type === "string") out.type = [out.type, "null"];
    else out = { anyOf: [out, { type: "null" }] };
  }
  if (schema._hasDefault && typeof schema._default !== "function") out.default = schema._default;
  if (schema.note) out.description = schema.note;
  return out;
}
