// Helpers for data from outside: JSON bodies, upstream answers, saved files, caught errors.

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** The fields of a value from outside. Each one is unknown, and there are none when it is not an object. */
export function fieldsOf(value: unknown): Record<string, unknown> {
  return isObject(value) ? value : {};
}

// Array.isArray alone would make every entry `any`.
export function isList(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

/** The code of a Node.js error, such as ENOENT. */
export function errorCode(error: unknown): string | undefined {
  const { code } = fieldsOf(error);
  return typeof code === 'string' ? code : undefined;
}
