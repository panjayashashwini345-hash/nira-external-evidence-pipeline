import { fetchCrossrefDetails } from "../providers/crossrefProvider.js";
import { fetchEuropePmcDetails } from "../providers/europePmcProvider.js";
import { fetchPubMedDetails } from "../providers/pubmedProvider.js";
import { normalizeEvidenceRecord } from "./evidenceNormalizationService.js";

const PROVIDERS = [
  { key: "pubmed", name: "PubMed" },
  { key: "europepmc", name: "Europe PMC" },
  { key: "crossref", name: "Crossref" },
];
const DEFAULT_TIMEOUT_MS = 16000;
const DOI_PATTERN = /^10\.\d{4,9}\/\S+$/i;
const FIELD_NAMES = [
  "doi",
  "pmid",
  "pmcid",
  "title",
  "authors",
  "journal",
  "publisher",
  "publicationDate",
];
const ID_FIELDS = ["doi", "pmid", "pmcid"];
const KEY_METADATA_FIELDS = ["title", "authors", "journal", "publicationDate"];

export class PublicationVerificationError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = "PublicationVerificationError";
    this.statusCode = statusCode;
  }
}

export function normalizeVerificationDoi(value) {
  if (typeof value !== "string") {
    return null;
  }

  let doi = value.trim();
  if (!doi) {
    return null;
  }

  if (/^doi:/i.test(doi)) {
    doi = doi.replace(/^doi:\s*/i, "");
  } else if (/^https?:\/\//i.test(doi)) {
    try {
      const url = new URL(doi);
      if (!["doi.org", "dx.doi.org"].includes(url.hostname.toLowerCase())) {
        return null;
      }
      doi = decodeURIComponent(url.pathname.replace(/^\/+/, ""));
    } catch {
      return null;
    }
  }

  try {
    doi = decodeURIComponent(doi).trim();
  } catch {
    return null;
  }

  return DOI_PATTERN.test(doi) ? doi.toLowerCase() : null;
}

export async function verifyPublication(identifiers, options = {}) {
  const requested = normalizeIdentifiers(identifiers);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const providerCalls = {
    pubmed: options.providers?.pubmed ?? ((pmids) => fetchPubMedDetails(pmids)),
    europepmc: options.providers?.europepmc ?? ((ids) => fetchEuropePmcDetails(ids)),
    crossref: options.providers?.crossref ?? ((dois) => fetchCrossrefDetails(dois)),
  };
  const states = Object.fromEntries(PROVIDERS.map(({ key, name }) => [
    key,
    {
      sourceProvider: name,
      status: "not_queried",
      records: [],
      errors: [],
    },
  ]));

  const runProvider = async (key, argument, identifierKeys) => {
    const state = states[key];
    if (typeof providerCalls[key] !== "function") {
      state.status = "unavailable";
      state.errors.push("Provider adapter is unavailable.");
      return;
    }

    state.status = "pending";
    try {
      const result = await withTimeout(
        () => providerCalls[key](argument),
        timeoutMs,
        `${state.sourceProvider} request timed out.`,
      );
      if (!isRecord(result) || !Array.isArray(result.articles) ||
        !result.articles.every(isRecord)) {
        state.status = "malformed_response";
        state.errors.push("Malformed publication data received from provider.");
        return;
      }

      const records = result.articles.map((record) =>
        normalizeEvidenceRecord(record, { sourceProvider: state.sourceProvider })
      );
      if (records.some((record) => !record)) {
        state.status = "malformed_response";
        state.errors.push("Malformed publication data received from provider.");
        return;
      }

      state.records.push(...records);
      state.status = state.records.length ? "available" : "not_found";
      state.queriedIdentifiers = [
        ...(state.queriedIdentifiers || []),
        ...identifierKeys,
      ];
    } catch (error) {
      state.status = error?.verificationTimeout
        ? "timed_out"
        : state.records.length
          ? "available_with_errors"
          : "unavailable";
      state.errors.push(safeErrorMessage(error));
    }
  };

  const europeIdentifiers = toEuropePmcIdentifiers(requested);
  const initialCalls = [];
  if (requested.pmid) {
    initialCalls.push(runProvider("pubmed", [requested.pmid], [`pmid:${requested.pmid}`]));
  }
  initialCalls.push(runProvider(
    "europepmc",
    europeIdentifiers,
    europeIdentifiers.map(({ type, value }) => `${type}:${value}`),
  ));
  if (requested.doi) {
    initialCalls.push(runProvider(
      "crossref",
      [requested.doi],
      [`doi:${requested.doi}`],
    ));
  }
  await Promise.all(initialCalls);

  const records = () => PROVIDERS.flatMap(({ key }) => states[key].records);
  const discoveredPmids = unique(
    records().map((record) => normalizePmid(record.pmid)).filter(Boolean),
  ).filter((pmid) => pmid !== requested.pmid);
  if (discoveredPmids.length) {
    await runProvider(
      "pubmed",
      discoveredPmids.slice(0, 100),
      discoveredPmids.slice(0, 100).map((pmid) => `pmid:${pmid}`),
    );
  }

  if (!requested.doi) {
    const discoveredDois = unique(
      records().map((record) => normalizeVerificationDoi(record.doi)).filter(Boolean),
    ).slice(0, 10);
    if (discoveredDois.length) {
      await runProvider(
        "crossref",
        discoveredDois,
        discoveredDois.map((doi) => `doi:${doi}`),
      );
    }
  }

  const comparisons = FIELD_NAMES.map((field) =>
    compareField(field, requested, states)
  );
  const sharedIdentity = findSharedIdentity(states);
  const requestedIdentifierMatch = hasRequestedIdentifierMatch(requested, states);
  const identityEstablished = Boolean(sharedIdentity || requestedIdentifierMatch);
  const conflicts = comparisons.filter((comparison) => comparison.conflict);
  const hasProviderFailures = PROVIDERS.some(({ key }) =>
    states[key].errors.length > 0 ||
    states[key].status === "timed_out" ||
    states[key].status === "unavailable" ||
    states[key].status === "malformed_response"
  );
  const hasMissingResults = PROVIDERS.some(({ key }) =>
    states[key].status === "not_found"
  );
  const anyDoiAvailable = Boolean(requested.doi) ||
    records().some((record) => normalizeVerificationDoi(record.doi));
  const doiIdentityConfirmed = sharedIdentity?.field === "doi";
  const titleMatches = matchesAcrossProviders("title", comparisons, states);
  const supportingMetadataMatches = ["authors", "journal", "publicationDate"]
    .some((field) => matchesAcrossProviders(field, comparisons, states));

  let status = "unverified";
  if (conflicts.length) {
    status = "metadata_conflict";
  } else if (identityEstablished) {
    const enoughCrossProviderEvidence =
      Boolean(sharedIdentity) &&
      titleMatches &&
      supportingMetadataMatches &&
      (!anyDoiAvailable || doiIdentityConfirmed) &&
      !hasProviderFailures &&
      !hasMissingResults;
    status = enoughCrossProviderEvidence ? "verified" : "partial_match";
  }

  return {
    verificationType: "publication_identity_and_metadata",
    scope: "Metadata consistency only; this does not assess scientific validity or study quality.",
    status,
    identity: {
      established: identityEstablished,
      basis: sharedIdentity?.field || (requestedIdentifierMatch ? "requested_identifier" : null),
      value: sharedIdentity?.value || null,
      providers: sharedIdentity?.providers || [],
    },
    requestedIdentifiers: requested,
    providers: PROVIDERS.map(({ key }) => ({
      sourceProvider: states[key].sourceProvider,
      status: states[key].status,
      recordCount: states[key].records.length,
      errors: states[key].errors,
      records: states[key].records,
    })),
    comparisons,
    conflicts,
  };
}

function normalizeIdentifiers(value) {
  if (!isRecord(value)) {
    throw new PublicationVerificationError(
      "Provide at least one DOI, PMID, or PMCID.",
    );
  }

  const requested = { doi: null, pmid: null, pmcid: null };
  if (value.doi !== undefined) {
    requested.doi = normalizeVerificationDoi(value.doi);
    if (!requested.doi) {
      throw new PublicationVerificationError("Provide a valid DOI, DOI URL, or doi: value.");
    }
  }
  if (value.pmid !== undefined) {
    requested.pmid = typeof value.pmid === "string" ? value.pmid.trim() : "";
    if (!/^[1-9]\d*$/.test(requested.pmid)) {
      throw new PublicationVerificationError("Provide a valid positive numeric PMID.");
    }
  }
  if (value.pmcid !== undefined) {
    requested.pmcid = typeof value.pmcid === "string" ? value.pmcid.trim().toUpperCase() : "";
    if (!/^PMC[1-9]\d*$/.test(requested.pmcid)) {
      throw new PublicationVerificationError("Provide a valid PMCID.");
    }
  }
  if (!requested.doi && !requested.pmid && !requested.pmcid) {
    throw new PublicationVerificationError("Provide at least one DOI, PMID, or PMCID.");
  }
  return requested;
}

function toEuropePmcIdentifiers(requested) {
  return ["pmid", "pmcid", "doi"]
    .filter((type) => requested[type])
    .map((type) => ({ type, value: requested[type] }));
}

function compareField(field, requested, states) {
  const values = { requested: requested[field] || null };
  const candidates = [];

  if (values.requested !== null) {
    candidates.push({ source: "requested", value: values.requested });
  }

  for (const { key, name } of PROVIDERS) {
    const providerValues = states[key].records
      .map((record) => getFieldValue(record, field))
      .filter(hasComparableValue);
    values[name] = providerValues.length === 0
      ? null
      : providerValues.length === 1
        ? providerValues[0]
        : providerValues;
    providerValues.forEach((value) => candidates.push({ source: name, value }));
  }

  let conflict = false;
  let comparedPairs = 0;
  for (let left = 0; left < candidates.length; left += 1) {
    for (let right = left + 1; right < candidates.length; right += 1) {
      const match = valuesMatch(field, candidates[left].value, candidates[right].value);
      if (match === null) {
        continue;
      }
      comparedPairs += 1;
      if (!match) {
        conflict = true;
      }
    }
  }

  return {
    field,
    values,
    matches: comparedPairs === 0 ? null : !conflict,
    conflict,
  };
}

function getFieldValue(record, field) {
  if (field === "authors") {
    return record.authors.map((author) => author.name).filter(Boolean);
  }
  return record[field];
}

function valuesMatch(field, left, right) {
  if (field === "publicationDate") {
    return datesMatch(left, right);
  }
  const leftKey = comparisonKey(field, left);
  const rightKey = comparisonKey(field, right);
  if (leftKey === null || rightKey === null) {
    return null;
  }
  return leftKey === rightKey;
}

function comparisonKey(field, value) {
  if (field === "doi") {
    return normalizeVerificationDoi(value);
  }
  if (field === "pmid") {
    return normalizePmid(value);
  }
  if (field === "pmcid") {
    return typeof value === "string" && /^PMC[1-9]\d*$/i.test(value.trim())
      ? value.trim().toUpperCase()
      : null;
  }
  if (field === "authors") {
    if (!Array.isArray(value) || value.length === 0) {
      return null;
    }
    const names = value.map(normalizeAuthorIdentity).filter(Boolean);
    return names.length ? names.join("|") : null;
  }
  return normalizeText(value);
}

function datesMatch(left, right) {
  const leftDate = dateParts(left);
  const rightDate = dateParts(right);
  if (!leftDate || !rightDate) {
    return null;
  }

  let sharedPrecision = false;
  for (const part of ["year", "month", "day"]) {
    if (leftDate[part] && rightDate[part]) {
      sharedPrecision = true;
      if (leftDate[part] !== rightDate[part]) {
        return false;
      }
    }
  }
  if (sharedPrecision) {
    return true;
  }
  if (leftDate.medlineDate && rightDate.medlineDate) {
    return normalizeText(leftDate.medlineDate) === normalizeText(rightDate.medlineDate);
  }
  return null;
}

function dateParts(value) {
  if (typeof value === "string" || typeof value === "number") {
    const text = String(value).trim();
    const match = text.match(/^(\d{4})(?:[-/](\d{1,2})(?:[-/](\d{1,2}))?)?/);
    return match
      ? { year: match[1], month: match[2]?.padStart(2, "0") || null, day: match[3]?.padStart(2, "0") || null }
      : { medlineDate: text };
  }
  if (!isRecord(value)) {
    return null;
  }

  const year = normalizeDatePart(value.year) ||
    yearFromText(value.medlineDate);
  const month = normalizeMonthPart(value.month);
  const day = normalizeDatePart(value.day);
  const medlineDate = typeof value.medlineDate === "string"
    ? value.medlineDate
    : null;
  return year || month || day || medlineDate
    ? { year, month, day, medlineDate }
    : null;
}

function normalizeDatePart(value) {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  return String(value).trim().padStart(2, "0");
}

function normalizeMonthPart(value) {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  const month = String(value).trim().toLowerCase();
  const monthNames = {
    jan: "01",
    feb: "02",
    mar: "03",
    apr: "04",
    may: "05",
    jun: "06",
    jul: "07",
    aug: "08",
    sep: "09",
    oct: "10",
    nov: "11",
    dec: "12",
  };
  if (/^(?:0?[1-9]|1[0-2])$/.test(month)) {
    return month.padStart(2, "0");
  }
  return monthNames[month.slice(0, 3)] || null;
}

function yearFromText(value) {
  if (typeof value !== "string") {
    return null;
  }
  return value.match(/\b(?:19|20)\d{2}\b/)?.[0] || null;
}

function normalizeText(value) {
  if (typeof value !== "string" && typeof value !== "number") {
    return null;
  }
  const text = String(value)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
  return text || null;
}

function normalizeAuthorIdentity(value) {
  const name = normalizeText(value);
  if (!name) {
    return null;
  }
  const parts = name.split(" ");
  const familyName = parts.pop();
  const givenInitials = parts.map((part) => part[0]).join("");
  return givenInitials ? `${familyName}|${givenInitials}` : familyName;
}

function findSharedIdentity(states) {
  const keys = ["doi", "pmid", "pmcid"];
  for (const field of keys) {
    for (let left = 0; left < PROVIDERS.length; left += 1) {
      const leftProvider = PROVIDERS[left];
      for (let right = left + 1; right < PROVIDERS.length; right += 1) {
        const rightProvider = PROVIDERS[right];
        for (const leftRecord of states[leftProvider.key].records) {
          for (const rightRecord of states[rightProvider.key].records) {
            const leftValue = comparisonKey(field, leftRecord[field]);
            const rightValue = comparisonKey(field, rightRecord[field]);
            if (leftValue && leftValue === rightValue) {
              return {
                field,
                value: leftValue,
                providers: [leftProvider.name, rightProvider.name],
              };
            }
          }
        }
      }
    }
  }
  return null;
}

function hasRequestedIdentifierMatch(requested, states) {
  return PROVIDERS.some(({ key }) => states[key].records.some((record) =>
    ID_FIELDS.some((field) => {
      if (!requested[field]) {
        return false;
      }
      return valuesMatch(field, requested[field], record[field]) === true;
    })
  ));
}

function matchesAcrossProviders(field, comparisons, states) {
  const comparison = comparisons.find((item) => item.field === field);
  if (!comparison || comparison.conflict) {
    return false;
  }

  const providerValues = PROVIDERS
    .map(({ key }) => states[key].records
      .map((record) => getFieldValue(record, field))
      .filter(hasComparableValue))
    .filter((values) => values.length > 0);
  if (providerValues.length < 2) {
    return false;
  }

  for (let left = 0; left < providerValues.length; left += 1) {
    for (let right = left + 1; right < providerValues.length; right += 1) {
      for (const leftValue of providerValues[left]) {
        for (const rightValue of providerValues[right]) {
          if (valuesMatch(field, leftValue, rightValue) !== true) {
            return false;
          }
        }
      }
    }
  }
  return true;
}

function hasComparableValue(value) {
  if (value === null || value === undefined || value === "") {
    return false;
  }
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  if (isRecord(value)) {
    return Object.values(value).some(hasComparableValue);
  }
  return true;
}

function normalizePmid(value) {
  return typeof value === "string" && /^[1-9]\d*$/.test(value.trim())
    ? value.trim()
    : null;
}

function unique(values) {
  return [...new Set(values)];
}

function withTimeout(operation, timeoutMs, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(message);
      error.verificationTimeout = true;
      reject(error);
    }, timeoutMs);
  });
  return Promise.race([Promise.resolve().then(operation), timeout])
    .finally(() => clearTimeout(timer));
}

function safeErrorMessage(error) {
  const message = typeof error?.message === "string"
    ? error.message
    : "Provider request failed.";
  return message
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [redacted]")
    .replace(/((?:api[_-]?key|access[_-]?token|authorization|password|client[_-]?secret)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s&,;]+)/gi, "$1[redacted]")
    .replace(/([?&](?:api[_-]?key|access[_-]?token|token)=)[^&\s]+/gi, "$1[redacted]");
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
