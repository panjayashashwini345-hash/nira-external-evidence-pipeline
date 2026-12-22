import { createHash } from "node:crypto";
import { loadProviderPolicy } from "./providerContractService.js";
import { inspectUntrustedContent } from "./contentSafetyService.js";
import { sanitizeUntrustedData } from "./secretRedactionService.js";

const IDENTITY_FIELDS = [
  "doi",
  "pmid",
  "pmcid",
  "title",
  "year",
  "publicationDate",
  "journal",
  "authors",
  "publicationType",
];
const SECRET_KEY = /(?:api[_-]?key|access[_-]?token|authorization|password|client[_-]?secret|credential)/i;

export class PublicationIdentityError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = "PublicationIdentityError";
    this.statusCode = statusCode;
  }
}

export function resolvePublicationIdentity(input, options = {}) {
  const records = Array.isArray(input)
    ? input
    : isRecord(input) && Array.isArray(input.records)
      ? input.records
      : input === undefined || input === null
        ? []
        : [input];
  if (!records.every((record) => isRecord(record))) {
    throw new PublicationIdentityError("Records must be publication objects.");
  }

  const policy = loadProviderPolicy();
  const providers = [...new Set(records
    .map((record) => cleanText(record.provider || record.sourceProvider))
    .filter(Boolean))];
  const invalidIdentifiers = findInvalidIdentifiers(records);
  const contentSafety = records.map(inspectUntrustedContent);
  const conflicts = [
    ...findConflicts(records),
    ...invalidIdentifiers.map(({ field, values }) => ({ field, values, invalid: true })),
  ];
  const hasUsableIdentifier = records.some((record) =>
    normalizeDoi(record.doi) || normalizePmid(record.pmid) ||
    normalizePmcid(record.pmcid)
  );
  const hasRetraction = records.some((record) =>
    record.retracted === true ||
    /retract/i.test(String(record.publicationStatus || record.retractionStatus || ""))
  );
  const hasInjectionFlag = contentSafety.some((result) => result.flagged);
  const sharedIdentifier = hasSharedIdentifier(records);
  let identityStatus;
  let reason;

  if (hasRetraction) {
    identityStatus = "blocked_retracted";
    reason = "A provider record flags this publication as retracted.";
  } else if (hasInjectionFlag) {
    identityStatus = "blocked_untrusted_content";
    reason = "A provider record is flagged for untrusted or injection-like content.";
  } else if (options.error || options.providerError || options.providerUnavailable) {
    identityStatus = "provider_unavailable";
    reason = "At least one provider was unavailable; identity could not be established.";
  } else if (invalidIdentifiers.length) {
    identityStatus = "identity_conflict";
    reason = "Provider records contain malformed publication identifiers.";
  } else if (!records.length || !hasUsableIdentifier) {
    identityStatus = "insufficient_evidence";
    reason = "No record set with a stable publication identifier was available.";
  } else if (conflicts.length) {
    identityStatus = "identity_conflict";
    reason = "Provider records contain conflicting identifiers or publication metadata.";
  } else if (providers.length < 2 || !sharedIdentifier) {
    identityStatus = "identity_unconfirmed";
    reason = providers.length < 2
      ? "A single provider cannot establish cross-provider identity."
      : "No stable identifier is shared across the provider records.";
  } else {
    identityStatus = "identity_matched_quarantine";
    reason = "Provider records share a stable identifier and have no detected identity conflicts.";
  }

  const reviewState = policy.default_state;
  const blocked = identityStatus === "blocked_retracted" ||
    identityStatus === "blocked_untrusted_content";
  return {
    identityStatus,
    reason,
    groupId: createGroupId(records),
    providers,
    independentEvidenceUnits: conflicts.length ? null : countEvidenceUnits(records),
    comparedFields: IDENTITY_FIELDS,
    conflictingFields: sanitizeUntrustedData(conflicts),
    invalidIdentifiers: sanitizeUntrustedData(invalidIdentifiers),
    reviewState,
    productionEligible: false,
    records: records.map((record, index) => ({
      originalRecord: sanitizeUntrustedData(sanitizeRecord(record)),
      contentSafety: contentSafety[index],
      reviewState,
      blocked,
      productionEligible: false,
    })),
  };
}

function findConflicts(records) {
  const conflicts = [];
  for (const field of IDENTITY_FIELDS) {
    const values = new Set(records
      .map((record) => normalizedField(field, record))
      .filter(Boolean));
    const conflicting = field === "publicationDate"
      ? publicationDatesConflict(records)
      : values.size > 1;
    if (conflicting) {
      conflicts.push({
        field,
        values: [...values],
      });
    }
  }
  for (const [index, record] of records.entries()) {
    const recordYear = extractYear(record.year);
    const dateYear = extractYear(record.publicationDate);
    if (recordYear && dateYear && recordYear !== dateYear) {
      conflicts.push({
        field: "year",
        recordIndex: index,
        values: [recordYear, dateYear],
      });
    }
  }
  return conflicts;
}

function findInvalidIdentifiers(records) {
  const invalid = [];
  for (const [index, record] of records.entries()) {
    for (const [field, value, normalizer] of [
      ["doi", record.doi, normalizeDoi],
      ["pmid", record.pmid, normalizePmid],
      ["pmcid", record.pmcid, normalizePmcid],
    ]) {
      if (value !== null && value !== undefined && value !== "" && !normalizer(value)) {
        invalid.push({
          field,
          recordIndex: index,
          provider: cleanText(record.provider || record.sourceProvider),
          value: sanitizeRecord(value),
        });
      }
    }
  }
  return invalid;
}

function normalizedField(field, record) {
  switch (field) {
    case "doi":
      return normalizeDoi(record.doi);
    case "pmid":
      return normalizePmid(record.pmid);
    case "pmcid":
      return normalizePmcid(record.pmcid);
    case "title":
      return normalizeTitle(record.title);
    case "year":
      return extractYear(record.year ?? record.publicationDate);
    case "publicationDate":
      return normalizePublicationDate(record.publicationDate ?? record.year);
    case "journal":
      return normalizeComparableText(record.journal);
    case "authors":
      return normalizeAuthorList(record.authors);
    case "publicationType":
      return normalizeTypeList(record.publicationType ?? record.publicationTypes);
    default:
      return null;
  }
}

function hasSharedIdentifier(records) {
  for (const field of ["doi", "pmid", "pmcid"]) {
    const counts = new Map();
    for (const record of records) {
      const value = normalizedField(field, record);
      if (value) {
        counts.set(value, (counts.get(value) || 0) + 1);
      }
    }
    if ([...counts.values()].some((count) => count > 1)) {
      return true;
    }
  }
  return false;
}

function countEvidenceUnits(records) {
  const units = new Set();
  for (const record of records) {
    const key = normalizeDoi(record.doi) ||
      normalizePmid(record.pmid) ||
      normalizePmcid(record.pmcid);
    if (key) {
      units.add(key);
    }
  }
  return units.size;
}

function createGroupId(records) {
  const identifiers = records.map((record) =>
    normalizeDoi(record.doi) ||
    normalizePmid(record.pmid) ||
    normalizePmcid(record.pmcid) ||
    normalizeTitle(record.title)
  ).filter(Boolean).sort();
  const signature = identifiers.join("|") || "no-identifiers";
  return `identity:${createHash("sha256").update(signature).digest("hex").slice(0, 16)}`;
}

function normalizeDoi(value) {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.trim()
    .replace(/^doi:\s*/i, "")
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "")
    .toLowerCase();
  return /^10\.\d{4,9}\/\S+$/.test(normalized) ? `doi:${normalized}` : null;
}

function normalizePmid(value) {
  const pmid = typeof value === "string" || typeof value === "number"
    ? String(value).trim()
    : "";
  return /^[1-9]\d*$/.test(pmid) ? pmid : null;
}

function normalizePmcid(value) {
  const pmcid = typeof value === "string" ? value.trim() : "";
  return pmcid && /^PMC[1-9]\d*$/i.test(pmcid) ? pmcid.toUpperCase() : null;
}

function normalizePublicationDate(value) {
  const year = extractYear(value);
  if (!year) {
    return null;
  }
  const dateMatch = typeof value === "string"
    ? value.match(/\b(?:19|20)\d{2}(?:[-/](\d{1,2})(?:[-/](\d{1,2}))?)?/)
    : null;
  const monthValue = isRecord(value) ? value.month : dateMatch?.[1];
  const dayValue = isRecord(value) ? value.day : dateMatch?.[2];
  const month = monthValue === undefined || monthValue === null
    ? null
    : String(monthValue).padStart(2, "0");
  const day = dayValue === undefined || dayValue === null
    ? null
    : String(dayValue).padStart(2, "0");
  return `${year}${month ? `-${month}` : ""}${day ? `-${day}` : ""}`;
}

function publicationDatesConflict(records) {
  const dates = records.map((record) => dateParts(record.publicationDate ?? record.year));
  for (let left = 0; left < dates.length; left += 1) {
    for (let right = left + 1; right < dates.length; right += 1) {
      if (dates[left].year && dates[right].year &&
        dates[left].year !== dates[right].year) {
        return true;
      }
      if (dates[left].month && dates[right].month &&
        dates[left].month !== dates[right].month) {
        return true;
      }
      if (dates[left].day && dates[right].day &&
        dates[left].day !== dates[right].day) {
        return true;
      }
    }
  }
  return false;
}

function dateParts(value) {
  const normalized = normalizePublicationDate(value);
  if (!normalized) {
    return { year: null, month: null, day: null };
  }
  const [year, month = null, day = null] = normalized.split("-");
  return { year, month, day };
}

function normalizeComparableText(value) {
  return typeof value === "string"
    ? value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim() || null
    : null;
}

function normalizeAuthorList(value) {
  if (!Array.isArray(value)) {
    return null;
  }
  const names = value.map((author) =>
    normalizeComparableText(typeof author === "string"
      ? author
      : author?.name || [author?.foreName, author?.lastName].filter(Boolean).join(" "))
  ).filter(Boolean);
  return names.length ? names.join("|") : null;
}

function normalizeTypeList(value) {
  const types = (Array.isArray(value) ? value : [value])
    .map(normalizeComparableText)
    .filter(Boolean)
    .sort();
  return types.length ? types.join("|") : null;
}

function normalizeTitle(value) {
  return typeof value === "string"
    ? value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim() || null
    : null;
}

function extractYear(value) {
  if (typeof value === "number" && Number.isInteger(value)) {
    return String(value);
  }
  if (typeof value === "string") {
    return value.match(/\b(?:19|20)\d{2}\b/)?.[0] || null;
  }
  if (value && typeof value === "object") {
    return extractYear(value.year ?? value.pubYear ?? value.date);
  }
  return null;
}

function cleanText(value) {
  return typeof value === "string" ? value.trim() : null;
}

function sanitizeRecord(value) {
  if (Array.isArray(value)) {
    return value.map(sanitizeRecord);
  }
  if (!isRecord(value)) {
    return value;
  }
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !SECRET_KEY.test(key))
    .map(([key, nested]) => [key, sanitizeRecord(nested)]));
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
