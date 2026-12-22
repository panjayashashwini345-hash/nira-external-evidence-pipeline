import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { fileURLToPath } from "node:url";

const KIT_ROOT = new URL(
  "../../../NIRA_External_Evidence_Validation_Kit/NIRA_External_Evidence_Validation_Kit/",
  import.meta.url,
);
const POLICY_URL = new URL("contracts/policy.json", KIT_ROOT);
const PROVIDERS_URL = new URL("contracts/providers.json", KIT_ROOT);

export class ProviderRequestError extends Error {
  constructor(message, {
    statusCode = null,
    category = "provider_error",
    requestAttempts = 0,
  } = {}) {
    super(message);
    this.name = "ProviderRequestError";
    this.statusCode = statusCode;
    this.errorCategory = category;
    this.requestAttempts = requestAttempts;
  }
}

export function loadProviderPolicy() {
  const policy = readJson(POLICY_URL);
  if (
    policy.mode !== "research_only" ||
    policy.production_write !== false ||
    policy.default_state !== "quarantined" ||
    !Array.isArray(policy.approval_required) ||
    !policy.approval_required.includes("scientific_reviewer") ||
    !policy.approval_required.includes("safety_review") ||
    policy.allow_snippets_as_evidence !== false ||
    policy.allow_unlicensed_fulltext_storage !== false ||
    !Number.isInteger(policy.max_serp_calls_per_run) ||
    policy.max_serp_calls_per_run < 1 ||
    policy.max_serp_calls_per_run > 12 ||
    !Number.isInteger(policy.timeout_seconds) ||
    policy.timeout_seconds < 1 ||
    policy.timeout_seconds > 15 ||
    !Number.isInteger(policy.max_response_bytes) ||
    policy.max_response_bytes < 1 ||
    policy.max_response_bytes > 2_000_000 ||
    !Number.isInteger(policy.retries_max) ||
    policy.retries_max < 0 ||
    policy.retries_max > 2 ||
    !Array.isArray(policy.retry_on) ||
    !policy.retry_on.every((status) => [429, 502, 503, 504].includes(status)) ||
    !Array.isArray(policy.allowed_outbound_fields) ||
    !policy.allowed_outbound_fields.includes("query")
  ) {
    throw new Error("The official provider policy is malformed or unsafe.");
  }
  return policy;
}

export function loadProviderContracts() {
  const providers = readJson(PROVIDERS_URL);
  if (!Array.isArray(providers)) {
    throw new Error("The official provider contract must be an array.");
  }
  return providers;
}

export function loadOfficialQueryCase(caseId) {
  const cases = readJson(new URL("inputs/query_suite.json", KIT_ROOT));
  if (!Array.isArray(cases)) {
    throw new Error("The official query suite must be an array.");
  }
  return cases.find((item) => item.case_id === caseId) || null;
}

export async function requestProviderText(url, options = {}) {
  const policy = loadProviderPolicy();
  const requestUrl = validateProviderUrl(url);
  const timeoutMs = boundedInteger(
    options.timeoutMs,
    policy.timeout_seconds * 1000,
    policy.timeout_seconds * 1000,
    "timeoutMs",
  );
  const maxResponseBytes = boundedInteger(
    options.maxResponseBytes,
    policy.max_response_bytes,
    policy.max_response_bytes,
    "maxResponseBytes",
  );
  const retries = boundedInteger(
    options.retries,
    policy.retries_max,
    policy.retries_max,
    "retries",
  );
  const retryOn = policy.retry_on;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  let attempt = 0;
  let requestAttempts = 0;

  while (true) {
    attempt += 1;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetchWithSafeRedirects(requestUrl, fetchImpl, {
        method: "GET",
        headers: options.headers || {},
        signal: controller.signal,
      }, {
        beforeAttempt: options.beforeAttempt,
        onRequestAttempt: () => { requestAttempts += 1; },
      });

      if (!response.ok) {
        const status = response.status;
        if (retryOn.includes(status) && attempt <= retries) {
          await response.body?.cancel();
          clearTimeout(timer);
          await waitForRetry(response, attempt);
          continue;
        }
        let responseError = "";
        if ([400, 402, 403, 422].includes(status)) {
          responseError = await readBoundedBody(response, maxResponseBytes);
        } else {
          await response.body?.cancel();
        }
        const quotaExhausted = status === 402 || isQuotaExhaustion(responseError);
        throw new ProviderRequestError(
          quotaExhausted
            ? "Provider quota is exhausted."
            : status === 429
              ? "Provider rate limit reached (HTTP 429)."
              : retryOn.includes(status)
                ? `Provider retries exhausted after HTTP ${status}.`
                : `Provider request failed with HTTP ${status}.`,
          {
            statusCode: status,
            category: quotaExhausted
              ? "quota_exhausted"
              : status === 429
                ? "rate_limited"
                : retryOn.includes(status)
                    ? retries > 0
                      ? "retry_exhausted"
                      : "server_error"
                  : "http_error",
            requestAttempts,
          },
        );
      }

      const declaredSize = Number(response.headers?.get?.("content-length"));
      if (Number.isFinite(declaredSize) && declaredSize > maxResponseBytes) {
        throw new ProviderRequestError("Provider response exceeded the configured size limit.", {
          category: "response_too_large",
          requestAttempts,
        });
      }

      return await readBoundedBody(response, maxResponseBytes);
    } catch (error) {
      if (error instanceof ProviderRequestError) {
        if (!error.requestAttempts) {
          error.requestAttempts = requestAttempts;
        }
        throw error;
      }
      if (error?.name === "AbortError") {
        throw new ProviderRequestError(
          `Provider request timed out after ${timeoutMs} milliseconds.`,
          { category: "timeout", requestAttempts },
        );
      }
      throw new ProviderRequestError("Unable to connect to the external provider.", {
        category: "network_error",
        requestAttempts,
      });
    } finally {
      clearTimeout(timer);
    }
  }
}

function isQuotaExhaustion(value) {
  return /quota|credits?\s+(?:limit|exhausted|used|remaining)|monthly limit|daily limit|out of searches|searches? exhausted|(?:no|zero|0)\s+(?:searches?|credits?)\s+(?:left|remaining)/i
    .test(value);
}

async function fetchWithSafeRedirects(initialUrl, fetchImpl, init, options) {
  const originalHost = initialUrl.hostname;
  let currentUrl = initialUrl;
  for (let redirectCount = 0; redirectCount <= 3; redirectCount += 1) {
    options.beforeAttempt?.();
    options.onRequestAttempt();
    const response = await fetchImpl(currentUrl.toString(), {
      ...init,
      redirect: "manual",
    });
    if (![301, 302, 303, 307, 308].includes(response.status)) {
      return response;
    }

    const location = response.headers?.get?.("location");
    await response.body?.cancel();
    if (!location || redirectCount === 3) {
      throw new ProviderRequestError(
        "Provider redirect was missing a destination or exceeded the redirect limit.",
        { category: "unsafe_redirect" },
      );
    }

    let redirectedUrl;
    try {
      redirectedUrl = new URL(location, currentUrl);
    } catch {
      throw new ProviderRequestError("Provider returned an invalid redirect destination.", {
        category: "unsafe_redirect",
      });
    }
    currentUrl = validateProviderUrl(redirectedUrl, {
      expectedHost: originalHost,
      redirect: true,
    });
  }
  throw new ProviderRequestError("Provider redirect limit was exceeded.", {
    category: "unsafe_redirect",
  });
}

function validateProviderUrl(value, options = {}) {
  let url;
  try {
    url = value instanceof URL ? new URL(value.href) : new URL(value);
  } catch {
    throw new ProviderRequestError("Outbound provider URL is invalid.", {
      category: options.redirect ? "unsafe_redirect" : "unsafe_url",
    });
  }

  const ipHost = url.hostname.replace(/^\[|\]$/g, "");
  if (!["http:", "https:"].includes(url.protocol) ||
    url.username || url.password || url.hash || url.port ||
    isIP(ipHost) ||
    options.expectedHost && url.hostname !== options.expectedHost) {
    throw new ProviderRequestError(
      options.redirect
        ? "Provider redirect destination is not permitted."
        : "Outbound provider URL is not permitted.",
      { category: options.redirect ? "unsafe_redirect" : "unsafe_url" },
    );
  }

  const contracts = loadProviderContracts();
  const matchingContracts = contracts.filter((contract) =>
    matchesContractUrl(url, contract.url) ||
    isCrossrefSearchUrl(url, contract)
  );
  if (!matchingContracts.length) {
    throw new ProviderRequestError(
      options.redirect
        ? "Provider redirect destination is not in the official provider contracts."
        : "Outbound provider URL is not in the official provider contracts.",
      { category: options.redirect ? "unsafe_redirect" : "unsafe_url" },
    );
  }

  const allowedHosts = new Set(matchingContracts.map((contract) =>
    new URL(contract.url.replace(/\{[^}]+\}/g, "NIRA_SAFE_SEGMENT")).hostname
  ));
  if (!allowedHosts.has(url.hostname)) {
    throw new ProviderRequestError("Outbound provider host is not approved.", {
      category: options.redirect ? "unsafe_redirect" : "unsafe_url",
    });
  }

  const allowedParams = new Set(matchingContracts.flatMap((contract) =>
    Object.keys(contract.params || {})
  ));
  if (url.hostname === "api.crossref.org" && url.pathname === "/works") {
    allowedParams.add("query.bibliographic");
    allowedParams.add("rows");
  }
  if (url.hostname === "www.ebi.ac.uk" &&
    url.pathname === "/europepmc/webservices/rest/search") {
    allowedParams.add("pageSize");
  }
  for (const key of url.searchParams.keys()) {
    if (!allowedParams.has(key)) {
      throw new ProviderRequestError("Outbound provider URL contains an unapproved parameter.", {
        category: options.redirect ? "unsafe_redirect" : "unsafe_url",
      });
    }
  }

  for (const contract of matchingContracts) {
    if (matchesContractUrl(url, contract.url) &&
      !validatePathParameters(url, contract.url, contract.provider)) {
      throw new ProviderRequestError("Outbound provider URL contains an invalid path parameter.", {
        category: options.redirect ? "unsafe_redirect" : "unsafe_url",
      });
    }
  }

  return url;
}

function matchesContractUrl(url, contractValue) {
  let contractUrl;
  try {
    contractUrl = new URL(contractValue.replace(/\{[^}]+\}/g, "NIRA_SAFE_SEGMENT"));
  } catch {
    return false;
  }
  if (url.protocol !== contractUrl.protocol ||
    url.hostname !== contractUrl.hostname ||
    url.port !== contractUrl.port) {
    return false;
  }

  const actualSegments = url.pathname.split("/");
  const contractSegments = contractUrl.pathname.split("/");
  return actualSegments.length === contractSegments.length &&
    contractSegments.every((segment, index) =>
      segment === "NIRA_SAFE_SEGMENT"
        ? Boolean(actualSegments[index]) && !actualSegments[index].includes("/")
        : segment === actualSegments[index]
    );
}

function isCrossrefSearchUrl(url, contract) {
  if (contract.provider !== "crossref" || url.pathname !== "/works") {
    return false;
  }
  const contractUrl = new URL(contract.url);
  return url.protocol === contractUrl.protocol &&
    url.hostname === contractUrl.hostname &&
    url.port === contractUrl.port;
}

function validatePathParameters(url, contractValue, provider) {
  const contractSegments = new URL(
    contractValue.replace(/\{[^}]+\}/g, "NIRA_SAFE_SEGMENT"),
  ).pathname.split("/");
  const actualSegments = url.pathname.split("/");
  const slot = contractSegments.findIndex((segment) => segment === "NIRA_SAFE_SEGMENT");
  if (slot < 0) {
    return true;
  }
  let value;
  try {
    value = decodeURIComponent(actualSegments[slot]);
  } catch {
    return false;
  }
  if (provider === "europe_fulltext") {
    return /^PMC[1-9]\d*$/i.test(value);
  }
  if (provider === "crossref") {
    return /^10\.\d{4,9}\/[A-Za-z0-9._;()/:+-]+$/i.test(value);
  }
  return Boolean(value) && !/[\\?#]/.test(value);
}

async function readBoundedBody(response, maximumBytes) {
  if (!response.body?.getReader) {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > maximumBytes) {
      throw new ProviderRequestError("Provider response exceeded the configured size limit.", {
        category: "response_too_large",
      });
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maximumBytes) {
        await reader.cancel();
        throw new ProviderRequestError("Provider response exceeded the configured size limit.", {
          category: "response_too_large",
        });
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(body);
}

async function waitForRetry(response, attempt) {
  const header = Number(response.headers?.get?.("retry-after"));
  const delayMs = Number.isFinite(header) && header > 0
    ? Math.min(header * 1000, 2000)
    : 200 * (2 ** (attempt - 1));
  await new Promise((resolve) => setTimeout(resolve, delayMs));
}

function boundedInteger(value, fallback, maximum, name) {
  const number = value === undefined ? fallback : value;
  if (!Number.isInteger(number) || number < 0 || number > maximum) {
    throw new RangeError(`${name} must be an integer between 0 and ${maximum}.`);
  }
  return number;
}

function readJson(url) {
  return JSON.parse(readFileSync(fileURLToPath(url), "utf8"));
}
