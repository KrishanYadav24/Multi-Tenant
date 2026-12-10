export class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export function requireThat(condition, message, status = 400, details) {
  if (!condition) throw new HttpError(status, message, details);
}

export function field(value, label, max = 120) {
  requireThat(typeof value === 'string' && value.trim().length > 0 && value.trim().length <= max,
    `${label} must be 1–${max} characters.`);
  return value.trim();
}

export function code(value, label) {
  const result = field(value, label, 48).toUpperCase();
  requireThat(/^[A-Z0-9][A-Z0-9_.-]*$/.test(result), `${label} contains unsupported characters.`);
  return result;
}

export function integer(value, label, min, max) {
  const parsed = typeof value === 'string' && /^-?\d+$/.test(value) ? Number(value) : value;
  requireThat(Number.isInteger(parsed) && parsed >= min && parsed <= max,
    `${label} must be an integer between ${min} and ${max}.`);
  return parsed;
}

export function flag(value, label) {
  if ([true, 1, '1', 'true'].includes(value)) return 1;
  if ([false, 0, '0', 'false'].includes(value)) return 0;
  throw new HttpError(400, `${label} must be true or false.`);
}

export function list(value, label, max = 20_000) {
  requireThat(Array.isArray(value) && value.length <= max, `${label} must be an array with at most ${max} items.`);
  return value;
}

export function record(value, label) {
  requireThat(value && typeof value === 'object' && !Array.isArray(value), `${label} must be an object.`);
  return value;
}

export function timestamp(value, label) {
  requireThat(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value),
    `${label} must be an ISO date and time with a UTC offset.`);
  const parsed = Date.parse(value);
  requireThat(Number.isFinite(parsed), `${label} is invalid.`);
  return parsed;
}
