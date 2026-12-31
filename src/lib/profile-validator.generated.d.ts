import type { ValidateFunction } from "ajv";

/** `JSON.stringify` of the schema that `validate` was compiled from. */
export const SCHEMA_JSON: string;
export const validate: ValidateFunction;
export default validate;
