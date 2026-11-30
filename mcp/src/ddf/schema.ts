// Access to the Defold resource schema generated from the engine's .proto files (scripts/gen-schema.ts).
import schemaJson from './schema.generated.json' with { type: 'json' };

export interface FieldSchema {
  name: string;
  number: number;
  label: 'required' | 'optional' | 'repeated';
  type: string;
  kind: 'scalar' | 'enum' | 'message';
  default?: string | number | boolean;
  resource?: true;
  runtimeOnly?: true;
}

export interface MessageSchema {
  fields: FieldSchema[];
}

export interface EnumSchema {
  values: Array<{ name: string; number: number; displayName?: string }>;
}

interface SchemaFile {
  defoldVersion: string;
  extensions: Record<string, string>;
  embeddedTypes: Record<string, string>;
  embeddedData: Record<string, { message?: string; byTypeField?: string }>;
  messages: Record<string, MessageSchema>;
  enums: Record<string, EnumSchema>;
}

const schema = schemaJson as unknown as SchemaFile;
const fieldIndex = new Map<string, Map<string, FieldSchema>>();

export const SCHEMA_DEFOLD_VERSION = schema.defoldVersion;

export function messageSchema(name: string): MessageSchema | undefined {
  return schema.messages[name];
}

export function enumSchema(name: string): EnumSchema | undefined {
  return schema.enums[name];
}

export function fieldSchema(message: string, field: string): FieldSchema | undefined {
  let idx = fieldIndex.get(message);
  if (!idx) {
    const m = schema.messages[message];
    if (!m) return undefined;
    idx = new Map(m.fields.map((f) => [f.name, f]));
    fieldIndex.set(message, idx);
  }
  return idx.get(field);
}

/** Message type for a resource path or extension (".collection", "collection", "/main/x.collection"). */
export function messageForResource(pathOrExt: string): string | undefined {
  const ext = pathOrExt.includes('.') ? pathOrExt.slice(pathOrExt.lastIndexOf('.') + 1) : pathOrExt;
  return schema.extensions[ext.toLowerCase()];
}

export function knownExtensions(): string[] {
  return Object.keys(schema.extensions);
}

/** Message type of an embedded component given its `type` field ("sprite" → SpriteDesc). */
export function messageForEmbeddedType(type: string): string | undefined {
  return schema.embeddedTypes[type] ?? schema.extensions[type];
}

/**
 * If `message.field` holds an embedded text-format document, return how to find its message type.
 * EmbeddedInstanceDesc.data → PrototypeDesc; EmbeddedComponentDesc.data → by the sibling `type` field.
 */
export function embeddedDataSpec(message: string, field: string): { message?: string; byTypeField?: string } | undefined {
  return schema.embeddedData[`${message}.${field}`];
}

export function isFloatType(t: string): boolean {
  return t === 'float' || t === 'double';
}

export function isIntegerType(t: string): boolean {
  return /^(u?int(32|64)|s?fixed(32|64)|sint(32|64))$/.test(t);
}

/** uint32/64 and fixed32/64; sint* and sfixed* are signed. */
export function isUnsignedType(t: string): boolean {
  return /^(uint|fixed)(32|64)$/.test(t);
}

export function shortType(f: FieldSchema): string {
  return f.kind === 'scalar' ? f.type : f.type.split('.').pop()!;
}

const orderMemo = new Map<string, Map<string, number>>();

/**
 * Sort key of each field when the Defold editor writes a message: its field number. The editor saves every
 * protobuf resource through protobuf's Java TextFormat printer (pb->str in the editor's protobuf.clj), which
 * writes fields in field-number order. (Some files in Defold's own save_data_project test project place newer
 * fields elsewhere by hand; that test compares parsed data, not text.)
 */
export function fieldRank(message: string): Map<string, number> {
  let ranks = orderMemo.get(message);
  if (!ranks) {
    ranks = new Map((messageSchema(message)?.fields ?? []).map((f) => [f.name, f.number]));
    orderMemo.set(message, ranks);
  }
  return ranks;
}
