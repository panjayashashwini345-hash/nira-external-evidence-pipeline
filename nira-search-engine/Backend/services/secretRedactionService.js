const SECRET_FIELD = /(?:api[_-]?key|serpapi[_-]?key|private[_-]?key|(?:access|refresh|id|auth|bearer|session)[_-]?token|authorization|password|client[_-]?secret|credential|(?:^|[_-])secret(?:$|[_-])|^token$)/i;
const SECRET_ASSIGNMENT = /\b(api[_-]?key|serpapi[_-]?key|private[_-]?key|(?:access|refresh|id|auth|bearer|session)[_-]?token|authorization|password|client[_-]?secret|credential|secret|token)\b(["']?\s*[:=]\s*["']?)([^\s"'&,;}\]]+)/gi;
const SECRET_QUERY_PARAMETER = /([?&](?:api[_-]?key|serpapi[_-]?key|private[_-]?key|(?:access|refresh|id|auth|bearer|session)[_-]?token|authorization|password|client[_-]?secret|credential|secret|token)=)[^&#\s]+/gi;
const SENSITIVE_ENVIRONMENT_VARIABLE = /(?:API[_-]?KEY|SERPAPI[_-]?KEY|PRIVATE[_-]?KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/i;

export function isSecretField(name) {
  return SECRET_FIELD.test(name) || /(?:secret|token)[A-Z]/.test(name);
}

export function redactSecretText(value) {
  if (typeof value !== "string") {
    return value;
  }

  let redacted = value
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [redacted]")
    .replace(SECRET_ASSIGNMENT, "$1$2[redacted]")
    .replace(SECRET_QUERY_PARAMETER, "$1[redacted]");

  for (const [name, secret] of Object.entries(process.env)) {
    if (!SENSITIVE_ENVIRONMENT_VARIABLE.test(name) ||
      typeof secret !== "string" ||
      secret.length < 4) {
      continue;
    }
    redacted = redacted.replace(new RegExp(escapeRegExp(secret), "g"), "[redacted]");
  }

  return redacted;
}

export function sanitizeUntrustedData(value, seen = new WeakSet()) {
  if (typeof value === "string") {
    return redactSecretText(value);
  }
  if (value === null || typeof value !== "object") {
    return typeof value === "function" || typeof value === "undefined" ? null : value;
  }
  if (seen.has(value)) {
    return null;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeUntrustedData(item, seen));
  }

  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !isSecretField(key))
      .map(([key, nested]) => [key, sanitizeUntrustedData(nested, seen)]),
  );
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
