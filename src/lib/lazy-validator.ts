import Ajv from "ajv";

/**
 * Ajv validator compiled on first use. Compiling a schema costs tens of
 * milliseconds, which a module-level `ajv.compile()` adds to every cue command
 * that merely imports the module.
 */
export function lazyValidator<T = unknown>(schema: object): (value: unknown) => value is T {
  let validate: ((value: unknown) => boolean) | undefined;
  return (value): value is T => (validate ??= new Ajv().compile(schema))(value);
}
