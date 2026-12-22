import { loadProviderPolicy } from "./providerContractService.js";
import {
  isSecretField,
  sanitizeUntrustedData,
} from "./secretRedactionService.js";

const FULL_TEXT_FIELD = /^(?:full[_-]?text(?:[_-]?(?:xml|body|content|html|document))?|article(?:$|[_-]?(?:body|content|text|html|xml|document))|body|content|document|raw[_-]?xml)$/i;
const STORAGE_FIELDS = fieldSet([
  "abstract", "abstracttext", "access", "accessassessment", "accessstatus",
  "affiliation", "affiliations", "articleid", "articletitle", "author",
  "authorlist", "authors", "canonicalurl", "commentcorrectionlist",
  "container-title", "contentsafety", "date", "date-parts", "dateparts",
  "discoveredvia", "discoverysnippet", "doi", "doi_url", "evidenceeligible",
  "evidencerecordid", "firstpublicationdate", "fulltextaccess", "fulltextavailable",
  "fulltextincluded", "fulltextlicense", "fulltextretrieved", "id",
  "injection_flag", "injectionflag", "integrityrelations", "isopenaccess",
  "ispaywalled", "paywalled", "issued", "issue",
  "issn", "journal", "journalinfo",
  "journaltitle", "keywords", "keywordlist", "license", "licenseinformation",
  "link", "metadata", "metadatacompleteness", "openaccess", "originalmetadata",
  "originalsource", "page", "pmcid", "pmid", "populationrelevance", "provider",
  "providerrecordid", "productioneligible", "publicationdate", "publicationstatus",
  "publicationtype", "publicationtypes", "pubdat", "pubtypelist", "publisher",
  "published", "published-online", "published-print", "query", "recordid",
  "recordkind", "recordurls", "retracted", "retractionstatus", "retrieved_at",
  "retrievedat", "reviewstate", "season", "snippet", "source", "sourcerecordurl",
  "sourcerecordurls", "sourceprovider", "sourceurl", "synthetic", "title",
  "type", "url", "volume", "website", "year",
]);
const PROVENANCE_FIELDS = fieldSet([
  "accessassessment", "accessstatus", "doi", "license", "metadata", "pmcid",
  "pmid", "provider", "providerrecordid", "publicationdate", "retrieved_at",
  "retrievedat", "source", "originalsource", "sourceprovider", "sourcerecordurl",
  "sourcerecordurls", "sourceurl", "title",
]);
const SOURCE_FIELDS = fieldSet([
  "canonical_url", "doi", "journal", "license", "pmcid", "pmid", "provider",
  "publisher", "publicationdate", "retraction_status", "retrieved_at",
  "retrievedat", "sourceprovider", "sourceurl", "title", "url", "website",
]);
const PERMITTED_LICENSE = /(?:public\s+domain|\bcc0\b|creativecommons\.org\/licenses\/(?:by|by-sa)(?:\/|$)|\bcc[- ]by(?:[- ]sa)?\b)/i;
const CREATIVE_COMMONS_LICENSE = /creativecommons\.org\/licenses\/|creative\s+commons|\bcc[- ]/i;
const RESTRICTED_LICENSE = /all rights reserved|proprietary|paywall|subscription required|no redistribution|not for reuse/i;

export function assessPublicationAccess(record) {
  if (!isRecord(record)) {
    throw new TypeError("Publication access assessment requires a record object.");
  }

  const sourceRecords = Array.isArray(record.originalMetadata)
    ? record.originalMetadata
      .filter((entry) => isRecord(entry) && isRecord(entry.metadata))
      .map((entry) => entry.metadata)
    : [];
  const license = record.fullTextLicense ??
    record.license ??
    record.licenseInformation ??
    sourceRecords.map((source) =>
      source.fullTextLicense ?? source.license ?? source.licenseInformation
    ).find(Boolean) ??
    null;
  const licenseText = getLicenseText(license);
  const accessSignals = [
    record.accessStatus,
    record.access,
    record.fullTextAccess,
    isTrue(record.isPaywalled) || isTrue(record.paywalled) ? "paywalled" : null,
    isTrue(record.isOpenAccess) || isTrue(record.openAccess) ? "open_access" : null,
    ...sourceRecords.flatMap((source) => [
      source.accessStatus,
      source.access,
      source.fullTextAccess,
      isTrue(source.isPaywalled) || isTrue(source.paywalled) ? "paywalled" : null,
      isTrue(source.isOpenAccess) || isTrue(source.openAccess) ? "open_access" : null,
    ]),
  ].filter((value) => typeof value === "string");
  const signalStatus = accessSignals.map(normalizeAccessStatus).find(Boolean) || null;
  const restricted = signalStatus === "restricted" ||
    (typeof licenseText === "string" && RESTRICTED_LICENSE.test(licenseText));
  const storageAllowed = isStorableLicense(license);
  const openAccessLicense = typeof licenseText === "string" &&
    CREATIVE_COMMONS_LICENSE.test(licenseText);
  const status = restricted
    ? "restricted"
    : signalStatus === "open_access" || openAccessLicense ||
      hasPermissiveLicenseStatus(license)
      ? "open_access"
      : signalStatus === "licensed" || licenseText
        ? "licensed"
        : "unknown";

  return {
    status,
    license: sanitizeUntrustedData(license),
    sourceUrl: sanitizeUntrustedData(
      record.sourceUrl || record.url || record.source?.url || null,
    ),
    fullTextStorageAllowed: storageAllowed,
  };
}

export function sanitizePublicationForStorage(record) {
  if (!isRecord(record)) {
    throw new TypeError("Publication storage sanitization requires a record object.");
  }

  const access = assessPublicationAccess(record);
  const sanitized = sanitizeRecord(
    record,
    access.fullTextStorageAllowed,
    new WeakSet(),
    "record",
  );
  const policy = loadProviderPolicy();
  const mayStoreFullText = policy.allow_unlicensed_fulltext_storage === false
    ? access.fullTextStorageAllowed
    : true;

  if (!mayStoreFullText) {
    removeFullTextFields(sanitized);
  }

  sanitized.accessAssessment = access;
  return sanitized;
}

function sanitizeRecord(value, allowFullText, seen = new WeakSet(), scope = "record") {
  if (typeof value === "string") {
    return sanitizeUntrustedData(value);
  }
  if (value === null || typeof value !== "object") {
    return sanitizeUntrustedData(value);
  }
  if (seen.has(value)) {
    return null;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeRecord(item, allowFullText, seen, scope));
  }

  const allowedFields = allowFullText
    ? null
    : scope === "record"
      ? STORAGE_FIELDS
      : scope === "provenance"
        ? PROVENANCE_FIELDS
        : scope === "source"
          ? SOURCE_FIELDS
          : null;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) =>
        !isSecretField(key) &&
        (allowFullText || !FULL_TEXT_FIELD.test(key)) &&
        (!allowedFields || allowedFields.has(key.toLowerCase()))
      )
      .map(([key, nested]) => [
        key,
        key === "metadata" && scope === "provenance" && isRecord(nested)
          ? sanitizePublicationForStorage(nested)
          : sanitizeRecord(
            nested,
            allowFullText,
            seen,
            nestedScope(key),
          ),
      ]),
  );
}

function nestedScope(key) {
  const normalized = key.toLowerCase();
  if (normalized === "originalmetadata") {
    return "provenance";
  }
  if (normalized === "originalsource" || normalized === "source") {
    return "source";
  }
  return "nested";
}

function removeFullTextFields(value) {
  if (!value || typeof value !== "object") {
    return;
  }
  if (Array.isArray(value)) {
    value.forEach(removeFullTextFields);
    return;
  }
  for (const key of Object.keys(value)) {
    if (FULL_TEXT_FIELD.test(key)) {
      delete value[key];
    } else {
      removeFullTextFields(value[key]);
    }
  }
}

function getLicenseText(license) {
  if (typeof license === "string") {
    const text = license.trim();
    return /^(?:unknown|unknown_or_restricted|not stated|not available|none)$/i.test(text)
      ? null
      : text || null;
  }
  if (!isRecord(license)) {
    return null;
  }
  const values = [
    license.declaration,
    license.name,
    license.type,
    license.url,
    license.licenseUrl,
  ].filter((value) => typeof value === "string" && value.trim());
  if (values.length) {
    return values.join(" ");
  }
  return /^(identified_permissive_license|public_domain)$/i.test(license.status || "")
    ? license.status
    : null;
}

function isStorableLicense(license) {
  const text = getLicenseText(license);
  if (!text || RESTRICTED_LICENSE.test(text)) {
    return false;
  }
  const hasTerms = typeof license === "object" && license !== null &&
    Boolean(license.declaration || license.name || license.type || license.url || license.licenseUrl);
  if (hasPermissiveLicenseStatus(license) && !hasTerms) {
    return true;
  }
  return PERMITTED_LICENSE.test(text) &&
    !/\bcc[- ]by[- ]?(?:nc|nd)\b|\/by-nc(?:-nd)?\/|\/by-nd\//i.test(text);
}

function hasPermissiveLicenseStatus(license) {
  const status = typeof license === "string" ? license : license?.status;
  return typeof status === "string" &&
    /^(identified_permissive_license|public_domain)$/i.test(status);
}

function normalizeAccessStatus(value) {
  const normalized = value.toLowerCase().replace(/[\s-]+/g, "_");
  if (/^(?:restricted|paywalled|closed|subscription|not_open_access)$/.test(normalized)) {
    return "restricted";
  }
  if (/^(?:open_access|openaccess|oa|public_domain)$/.test(normalized)) {
    return "open_access";
  }
  if (/^(?:licensed|licensed_access)$/.test(normalized)) {
    return "licensed";
  }
  return null;
}

function isTrue(value) {
  return value === true || value === "true";
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function fieldSet(fields) {
  return new Set(fields.map((field) => field.toLowerCase()));
}
