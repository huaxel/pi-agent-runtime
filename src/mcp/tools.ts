/**
 * Projects host tools into MCP-safe bridge definitions.
 *
 * Names are sanitized to `[a-zA-Z0-9_-]{1,64}`, root schemas are normalized
 * without discarding ambiguous compositions, collisions with bridge built-ins
 * are renamed deterministically, and the resulting catalog is sorted by
 * advertised name so tool-order permutations do not invalidate prompt caches.
 */

/** A host tool projected for MCP: sanitized advertised name, original host identity. */
export interface BridgeToolDef {
  /** MCP tool name advertised by the bridge server. */
  name: string;
  /** Original host tool name, used to dispatch the call back to the host. */
  piName: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** Structural subset of a host tool definition (zero Pi imports). */
export interface ProviderToolSource {
  name: string;
  description?: string;
  parameters?: unknown;
}

export const POLL_TOOL_NAME = "bridge_poll_result";
export const READ_RESULT_TOOL_NAME = "bridge_read_result";
export const DEFAULT_MAX_BRIDGED_TOOLS = 100;

export interface ProjectBridgeToolsOptions {
  /**
   * Names owned by the bridge's own tools. A projected tool that sanitizes onto
   * one of them is advertised under `<name>_pi` (or `<name>_pi2`, …) instead of
   * shadowing the built-in.
   */
  reserved?: ReadonlySet<string>;
  /**
   * Return `true` to drop a host tool (for example, self-delegation tools that
   * would loop back into the same adapter).
   */
  exclude?: (name: string) => boolean;
  /** Maximum number of projected tools. Defaults to 100. */
  maxTools?: number;
}

/** MCP tool names: [a-zA-Z0-9_-]{1,64}. Host names are sanitized into that. */
function toSafeBridgeName(name: string): string {
  const safe = name
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);
  return safe || "tool";
}

function jsonClone(value: unknown): Record<string, unknown> | undefined {
  try {
    const cloned: unknown = JSON.parse(JSON.stringify(value));
    if (cloned && typeof cloned === "object" && !Array.isArray(cloned)) {
      return cloned as Record<string, unknown>;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

const EMPTY_INPUT_SCHEMA = { type: "object", properties: {} } as const;

function isObjectSchema(value: Record<string, unknown>): boolean {
  return value.type === "object" && typeof value.properties === "object" && value.properties !== null;
}

/**
 * Normalize a tool schema for MCP `inputSchema`, which must be an object.
 *
 * Only unambiguous wrappers are unwrapped:
 * - `oneOf`/`anyOf` with a single non-null branch → that branch;
 * - `allOf` of plain object schemas with disjoint properties → merged object.
 *
 * Anything else (such as an ambiguous `oneOf` of two distinct objects) is
 * passed through unchanged rather than replaced with `{ properties: {} }`,
 * which would mislead the model into sending no arguments. Only a non-object
 * value becomes the empty object schema.
 */
export function normalizeBridgeInputSchema(value: unknown): Record<string, unknown> {
  const cloned = jsonClone(value);
  if (!cloned) return { ...EMPTY_INPUT_SCHEMA };
  const normalized = unwrapRootComposition(cloned, 0);
  if (normalized) return normalized;
  if (cloned.type === "object") {
    const properties = cloned.properties;
    return {
      ...cloned,
      properties:
        typeof properties === "object" && properties !== null && !Array.isArray(properties) ? properties : {},
    };
  }
  // Root compositions that could not be flattened still carry real schema
  // information; an empty or non-object schema carries none.
  if (Array.isArray(cloned.oneOf) || Array.isArray(cloned.anyOf) || Array.isArray(cloned.allOf)) return cloned;
  return { ...EMPTY_INPUT_SCHEMA };
}

function unwrapRootComposition(
  schema: Record<string, unknown>,
  depth: number,
): Record<string, unknown> | undefined {
  if (depth > 8) return undefined;
  if (isObjectSchema(schema)) return schema;
  const merge = (branches: unknown[]): Record<string, unknown> | undefined => {
    const properties: Record<string, unknown> = {};
    const required = new Set<string>();
    for (const branch of branches) {
      const record = jsonClone(branch);
      if (!record || !isObjectSchema(record)) return undefined;
      for (const key of Object.keys(record)) {
        if (key !== "type" && key !== "properties" && key !== "required") return undefined;
      }
      for (const key of Object.keys(record.properties as Record<string, unknown>)) {
        if (Object.hasOwn(properties, key)) return undefined;
      }
      Object.assign(properties, record.properties as Record<string, unknown>);
      if (Array.isArray(record.required)) {
        for (const key of record.required) if (typeof key === "string") required.add(key);
      }
    }
    return {
      type: "object",
      properties,
      ...(required.size > 0 ? { required: [...required] } : {}),
    };
  };
  if (Array.isArray(schema.allOf)) {
    const merged = merge(schema.allOf);
    if (merged) return merged;
  }
  for (const key of ["oneOf", "anyOf"] as const) {
    const branches = schema[key];
    if (!Array.isArray(branches)) continue;
    const concrete = branches.filter((branch) => {
      const record = jsonClone(branch);
      return !(record && record.type === "null");
    });
    if (concrete.length !== 1) continue;
    const only = jsonClone(concrete[0]);
    if (!only) continue;
    const unwrapped = unwrapRootComposition(only, depth + 1);
    if (unwrapped) return unwrapped;
  }
  return undefined;
}

/** First `name_pi`, `name_pi2`, … that neither the bridge nor a prior tool owns. */
function freeReservedName(
  base: string,
  seenNames: ReadonlySet<string>,
  reserved: ReadonlySet<string>,
): string {
  const taken = (candidate: string) => seenNames.has(candidate) || reserved.has(candidate);
  let candidate = `${base}_pi`;
  let suffix = 2;
  while (taken(candidate)) candidate = `${base}_pi${suffix++}`;
  return candidate;
}

/**
 * Project host tools into deterministic, sorted MCP bridge definitions.
 * First-seen wins on sanitized-name collisions.
 */
export function projectBridgeTools(
  sources: readonly ProviderToolSource[],
  options?: ProjectBridgeToolsOptions,
): BridgeToolDef[] {
  const defs: BridgeToolDef[] = [];
  const reserved = options?.reserved ?? new Set<string>();
  const exclude = options?.exclude;
  const maxTools = options?.maxTools ?? DEFAULT_MAX_BRIDGED_TOOLS;
  const seenNames = new Set<string>();
  const seenPiNames = new Set<string>();
  for (const source of sources) {
    if (defs.length >= maxTools) break;
    if (typeof source.name !== "string" || !source.name) continue;
    if (exclude?.(source.name)) continue;
    if (seenPiNames.has(source.name)) continue;
    const safe = toSafeBridgeName(source.name);
    if (seenNames.has(safe)) continue;
    const name = reserved.has(safe) ? freeReservedName(safe, seenNames, reserved) : safe;
    const inputSchema = normalizeBridgeInputSchema(source.parameters);
    seenPiNames.add(source.name);
    seenNames.add(name);
    defs.push({
      name,
      piName: source.name,
      description:
        typeof source.description === "string" && source.description.trim()
          ? source.description.trim().slice(0, 500)
          : `Pi tool ${source.name}`,
      inputSchema,
    });
  }
  return defs.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
}

/** Fingerprint the bridged catalog so callers can detect tool-set changes. */
export function bridgeToolsFingerprint(tools: readonly BridgeToolDef[]): string {
  const canonical = JSON.stringify(
    tools.map((tool) => [tool.name, tool.piName, tool.description, tool.inputSchema]),
  );
  let hash = 5381;
  for (let i = 0; i < canonical.length; i++) {
    hash = ((hash << 5) + hash + canonical.charCodeAt(i)) | 0;
  }
  return `n${tools.length}-h${(hash >>> 0).toString(16)}`;
}
