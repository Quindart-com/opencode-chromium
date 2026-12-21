import { z } from "zod";
import type { BrowserContext } from "../core/tool-definition.ts";
import { nodeFrameId } from "./operations/page-state.ts";

// Operation groups receive the shared composition bag and destructure only
// the capabilities they own.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type BrowserOperationDependencies = Record<string, any>;

export interface BrowserOperation {
  description: string;
  args: z.ZodRawShape;
  capabilityOnly?: boolean;
  execute(input: unknown, context: BrowserContext): Promise<string>;
}

const operationSchemas = new WeakMap<BrowserOperation, z.ZodObject>();

export function parseOperationInput(operation: BrowserOperation, input: unknown) {
  let schema = operationSchemas.get(operation);
  if (!schema) {
    schema = z.object(operation.args);
    operationSchemas.set(operation, schema);
  }
  return schema.parse(input);
}

type OperationDefinition<S extends z.ZodRawShape> = {
  description: string;
  args: S;
  execute(input: z.output<z.ZodObject<S>>, context: BrowserContext): unknown;
};

const frameId = z.string().min(1).max(300).optional();
const location = z.object({ frameId, nodeId: z.unknown().optional() });
const tabFields = { tabId: z.number().int().positive() };

export function defineBrowserOperation<S extends z.ZodRawShape>(definition: OperationDefinition<S>): BrowserOperation {
  const args = { frameId, ...definition.args };
  const schema = z.object(definition.args);
  return { ...definition, args, async execute(input, context) {
    const raw = input as { frameId?: unknown; nodeId?: unknown } | null | undefined;
    const selected = raw?.frameId === undefined && raw?.nodeId === undefined ? undefined : location.parse(input);
    const value = await definition.execute(schema.parse(input), { ...context, frameId: selected?.frameId ?? nodeFrameId(selected?.nodeId) ?? context.frameId });
    return JSON.stringify(value);
  } };
}

export function defineTabOperation<S extends z.ZodRawShape = Record<never, never>>(
  definition: Omit<OperationDefinition<typeof tabFields & S>, "args"> & { args?: S },
) {
  return defineBrowserOperation({ ...definition, args: { ...tabFields, ...definition.args } as typeof tabFields & S });
}

export function defineObjectOperation<S extends z.ZodRawShape>(definition: {
  args: S; description?: string; capabilityOnly?: boolean;
  execute(input: z.output<z.ZodObject<S>>, context: import("../core/tool-definition.ts").BrowserContext): unknown | Promise<unknown>;
}): BrowserOperation {
  const schema = z.object(definition.args);
  return { ...definition, description: definition.description ?? "Inspect the controlled browser.",
    async execute(input, context) { return JSON.stringify(await definition.execute(schema.parse(input), context)); } };
}
