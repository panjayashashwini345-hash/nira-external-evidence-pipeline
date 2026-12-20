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
const MAX_PUBMED_IDS = 100;
const MAX_EUROPEPMC_IDS = 100;
const MAX_CROSSREF_DOIS = 10;

const STATUS_PRIORITY = [
  "retracted_publication",
  "retraction_notice",
  "expression_of_concern",
  "corrected_publication",
  "correction_notice",
  "updated_or_republished_article",
];

export class PublicationIntegrityError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = "PublicationIntegrityError";
    this.statusCode = statusCode;
  }
}

export async function checkPublicationIntegrity(identifiers, options = {}) {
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
      primaryStatus: "not_queried",
      relatedStatus: "not_queried",
      primaryRecords: [],
      relatedRecords: [],
      errors: [],
    },
  ]));

  const queryProvider = async (providerKey, stage, argumentsValue, expectedIdentifiers) => {
    const state = states[providerKey];
    const slot = stage === "primary" ? "primaryRecords" : "relatedRecords";
    const statusKey = stage === "primary" ? "primaryStatus" : "relatedStatus";
    if (!argumentsValue || argumentsValue.length === 0) {
      return;
    }
    if (typeof providerCalls[providerKey] !== "function") {
      state[statusKey] = "unavailable";
      state.errors.push({
        stage,
        message: "Provider adapter is unavailable.",
      });
      return;
    }

    state[statusKey] = "pending";
    try {
      const response = await withTimeout(
        () => providerCalls[providerKey](argumentsValue),
        timeoutMs,
        `${state.sourceProvider} request timed out.`,
      );
      if (!isRecord(response) || !Array.isArray(response.articles) ||
        !response.articles.every(isRecord)) {
        state[statusKey] = "malformed_response";
        state.errors.push({
          stage,
          message: "Malformed publication data received from provider.",
        });
        return;
      }

      const matchingRecords = response.articles
        .map((rawRecord) => ({
          rawRecord,
          record: normalizeEvidenceRecord(rawRecord, {
            sourceProvider: state.sourceProvider,
          }),
        }))
        .filter((entry) => entry.record && matchesAnyIdentifier(entry.record, expectedIdentifiers));

      state[slot].push(...matchingRecords);
      const missingIdentifiers = expectedIdentifiers.filter((identifier) =>
        !matchingRecords.some((entry) =>
          matchesAnyIdentifier(entry.record, [identifier])
        )
      );
      state[statusKey] = matchingRecords.length === 0
        ? "not_found"
        : missingIdentifiers.length > 0
          ? "partial"
          : "available";
    } catch (error) {
      state[statusKey] = error?.integrityTimeout ? "timed_out" : "unavailable";
      state.errors.push({
        stage,
        message: safeErrorMessage(error),
      });
    }
  };

  const requestedIds = toIdentifierList(requested);
  const primaryCalls = [];
  if (requested.pmid) {
    primaryCalls.push(queryProvider(
      "pubmed",
      "primary",
      [requested.pmid],
      [{ type: "pmid", value: requested.pmid }],
    ));
  }
  primaryCalls.push(queryProvider(
    "europepmc",
    "primary",
    requestedIds,
    requestedIds,
  ));
  if (requested.doi) {
    primaryCalls.push(queryProvider(
      "crossref",
      "primary",
      [requested.doi],
      [{ type: "doi", value: requested.doi }],
    ));
  }
  await Promise.all(primaryCalls);

  const primaryRecords = () => PROVIDERS.flatMap(({ key }) => states[key].primaryRecords);
  const discoveredPmids = unique(primaryRecords()
    .map(({ record }) => record.pmid)
    .filter((pmid) => pmid && pmid !== requested.pmid));
  if (discoveredPmids.length) {
    await queryProvider(
      "pubmed",
      "primary",
      discoveredPmids.slice(0, MAX_PUBMED_IDS),
      discoveredPmids.slice(0, MAX_PUBMED_IDS).map((value) => ({ type: "pmid", value })),
    );
  }

  if (!requested.doi) {
    const discoveredDois = unique(primaryRecords()
      .map(({ record }) => normalizeDoi(record.doi))
      .filter(Boolean));
    if (discoveredDois.length) {
      await queryProvider(
        "crossref",
        "primary",
        discoveredDois.slice(0, MAX_CROSSREF_DOIS),
        discoveredDois.slice(0, MAX_CROSSREF_DOIS).map((value) => ({ type: "doi", value })),
      );
    }
  }

  const integrityRelations = primaryRecords().flatMap((entry) =>
    normalizeRelations(entry.rawRecord, entry.record)
  );
  const relatedHints = integrityRelations.filter((relation) =>
    relation.kind && relation.direction
  );
  const targetIdentifiers = primaryRecords().flatMap(({ record }) => recordIdentifiers(record));
  const relatedIdentifiers = uniqueIdentifiers(relatedHints
    .map((relation) => relation.relatedIdentifiers)
    .filter(hasIdentifier)
    .filter((relationIds) =>
      !identifiersOverlap(identifiersFromHint(relationIds), targetIdentifiers)
    )
    .flatMap(identifiersFromHint));

  const relatedPmids = unique(relatedIdentifiers
    .filter((identifier) => identifier.type === "pmid")
    .map((identifier) => identifier.value))
    .slice(0, MAX_PUBMED_IDS);
  const europeRelatedIdentifiers = relatedIdentifiers.slice(0, MAX_EUROPEPMC_IDS);
  const relatedDois = unique(relatedIdentifiers
    .filter((identifier) => identifier.type === "doi")
    .map((identifier) => identifier.value))
    .slice(0, MAX_CROSSREF_DOIS);
  const relatedCalls = [];
  if (relatedPmids.length) {
    relatedCalls.push(queryProvider(
      "pubmed",
      "related",
      relatedPmids,
      relatedPmids.map((value) => ({ type: "pmid", value })),
    ));
  }
  if (europeRelatedIdentifiers.length) {
    relatedCalls.push(queryProvider(
      "europepmc",
      "related",
      europeRelatedIdentifiers.map(({ type, value }) => ({ type, value })),
      europeRelatedIdentifiers,
    ));
  }
  if (relatedDois.length) {
    relatedCalls.push(queryProvider(
      "crossref",
      "related",
      relatedDois,
      relatedDois.map((value) => ({ type: "doi", value })),
    ));
  }
  await Promise.all(relatedCalls);

  const relatedRecords = PROVIDERS.flatMap(({ key }) => states[key].relatedRecords);
  const findings = buildIntegrityFindings(
    primaryRecords(),
    relatedHints,
    relatedRecords,
  );
  const providerDisagreements = findProviderDisagreements(findings);
  const providerFailures = PROVIDERS.flatMap(({ key }) =>
    states[key].errors.map((error) => ({
      sourceProvider: states[key].sourceProvider,
      ...error,
    }))
  );
  const relatedLookupsComplete = PROVIDERS.every(({ key }) =>
    states[key].relatedStatus === "not_queried" ||
    states[key].relatedStatus === "available"
  );
  const allPrimaryAvailable = PROVIDERS.every(({ key }) =>
    states[key].primaryStatus === "available"
  );
  const coverageComplete = allPrimaryAvailable &&
    relatedLookupsComplete &&
    providerFailures.length === 0;
  const observedStatuses = [...new Set(findings.map((finding) => finding.classification))];
  const integrityStatus = selectIntegrityStatus(observedStatuses, coverageComplete, providerDisagreements);
  const uncertainty = [];

  if (!coverageComplete) {
    uncertainty.push("One or more official provider checks or linked-notice lookups were incomplete.");
  }
  if (providerDisagreements.length) {
    uncertainty.push("Providers returned conflicting notice relationships; manual review is required.");
  }
  if (integrityStatus === "no_known_integrity_notice_found") {
    uncertainty.push(
      "No known integrity notice was returned by the queried sources; this does not prove that no notice exists.",
    );
  }
  if (integrityStatus === "unable_to_verify" && primaryRecords().length === 0) {
    uncertainty.push("No matching publication record was returned by the queried providers.");
  }

  return {
    requestedIdentifiers: requested,
    integrityStatus,
    observedStatuses,
    coverageStatus: coverageComplete ? "complete" : "partial",
    scope: "Publication integrity metadata only; this does not assess scientific validity, safety, or study quality.",
    providerResults: PROVIDERS.map(({ key }) => ({
      sourceProvider: states[key].sourceProvider,
      status: states[key].primaryStatus,
      relatedLookupStatus: states[key].relatedStatus,
      publicationRecords: states[key].primaryRecords.map(({ record }) => record),
      relatedRecords: states[key].relatedRecords.map(({ record }) => record),
      errors: states[key].errors,
    })),
    integrityNotices: findings.map(({ integrityKind, ...finding }) => finding),
    providerDisagreements,
    providerFailures,
    uncertainty,
  };
}

function normalizeIdentifiers(value) {
  if (!isRecord(value)) {
    throw new PublicationIntegrityError("Provide at least one DOI, PMID, or PMCID.");
  }
  const identifiers = { doi: null, pmid: null, pmcid: null };
  if (value.doi !== undefined) {
    identifiers.doi = normalizeDoi(value.doi);
    if (!identifiers.doi) {
      throw new PublicationIntegrityError("Provide a valid DOI, DOI URL, or doi: value.");
    }
  }
  if (value.pmid !== undefined) {
    identifiers.pmid = typeof value.pmid === "string" ? value.pmid.trim() : "";
    if (!/^[1-9]\d*$/.test(identifiers.pmid)) {
      throw new PublicationIntegrityError("Provide a valid positive numeric PMID.");
    }
  }
  if (value.pmcid !== undefined) {
    identifiers.pmcid = typeof value.pmcid === "string"
      ? value.pmcid.trim().toUpperCase()
      : "";
    if (!/^PMC[1-9]\d*$/.test(identifiers.pmcid)) {
      throw new PublicationIntegrityError("Provide a valid PMCID.");
    }
  }
  if (!identifiers.doi && !identifiers.pmid && !identifiers.pmcid) {
    throw new PublicationIntegrityError("Provide at least one DOI, PMID, or PMCID.");
  }
  return identifiers;
}

function toIdentifierList(identifiers) {
  return ["pmid", "pmcid", "doi"]
    .filter((type) => identifiers[type])
    .map((type) => ({ type, value: identifiers[type] }));
}

function normalizeDoi(value) {
  if (typeof value !== "string") {
    return null;
  }
  let doi = value.trim();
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

function matchesAnyIdentifier(record, expectedIdentifiers) {
  return expectedIdentifiers.some(({ type, value }) =>
    identifierValue(type, record[type]) === identifierValue(type, value)
  );
}

function identifierValue(type, value) {
  if (type === "doi") {
    return normalizeDoi(value);
  }
  if (type === "pmid") {
    return typeof value === "string" && /^[1-9]\d*$/.test(value.trim())
      ? value.trim()
      : null;
  }
  if (type === "pmcid") {
    return typeof value === "string" && /^PMC[1-9]\d*$/i.test(value.trim())
      ? value.trim().toUpperCase()
      : null;
  }
  return null;
}

function recordIdentifiers(record) {
  return [
    { type: "doi", value: normalizeDoi(record.doi) },
    { type: "pmid", value: identifierValue("pmid", record.pmid) },
    { type: "pmcid", value: identifierValue("pmcid", record.pmcid) },
  ].filter((identifier) => identifier.value);
}

function normalizeRelations(rawRecord, normalizedRecord) {
  const values = Array.isArray(rawRecord.integrityRelations)
    ? rawRecord.integrityRelations
    : [];
  return values.map((value) => {
    const type = firstText(value.type || value.relationType || value["#text"]);
    const reference = firstText(value.reference || value.refSource);
    const relatedIdentifiers = {
      doi: normalizeDoi(value.relatedDoi) || extractDoi(reference),
      pmid: identifierValue("pmid", value.relatedPmid),
      pmcid: identifierValue("pmcid", value.relatedPmcid),
    };
    if (value.relatedIdentifiers && isRecord(value.relatedIdentifiers)) {
      relatedIdentifiers.doi ||= normalizeDoi(value.relatedIdentifiers.doi);
      relatedIdentifiers.pmid ||= identifierValue("pmid", value.relatedIdentifiers.pmid);
      relatedIdentifiers.pmcid ||= identifierValue("pmcid", value.relatedIdentifiers.pmcid);
    }
    if (value.id && value.source?.toLowerCase() === "med") {
      relatedIdentifiers.pmid ||= identifierValue("pmid", value.id);
    } else if (value.id && /^PMC/i.test(value.id)) {
      relatedIdentifiers.pmcid ||= identifierValue("pmcid", value.id);
    } else if (value.id) {
      relatedIdentifiers.doi ||= normalizeDoi(value.id);
    }

    const normalizedRelation = classifyRelation(type);
    return normalizedRelation
      ? {
        ...normalizedRelation,
        rawType: type || null,
        reference: reference || null,
        relatedIdentifiers,
        sourceProvider: normalizedRecord.sourceProvider,
        sourceRecord: normalizedRecord,
      }
      : null;
  }).filter(Boolean);
}

function classifyRelation(value) {
  const type = normalizeToken(value);
  if (!type) {
    return null;
  }

  let kind = null;
  if (type.includes("expressionofconcern")) {
    kind = "expression_of_concern";
  } else if (type.includes("retraction") || type.includes("retracted")) {
    kind = "retraction";
  } else if (type.includes("erratum") || type.includes("correction")) {
    kind = "correction";
  } else if (type.includes("update") || type.includes("republish") || type.includes("republication")) {
    kind = "updated_or_republished";
  }
  if (!kind) {
    return null;
  }

  const noticeToOriginal = /(?:of|for|from)$/.test(type) ||
    /^(?:is|notice)/.test(type) && type.includes("of");
  const originalToNotice = /(?:in|has|by)$/.test(type) ||
    /^(?:has|isupdatedby|iscorrectedby|isretractedby)/.test(type);
  const direction = noticeToOriginal
    ? "notice_to_original"
    : originalToNotice
      ? "original_to_notice"
      : null;
  return direction ? { kind, direction } : null;
}

function extractDoi(value) {
  if (typeof value !== "string") {
    return null;
  }
  const match = value.match(/10\.\d{4,9}\/[^\s"<>]+/i);
  if (!match) {
    return null;
  }
  return normalizeDoi(match[0].replace(/[.,;]+$/, ""));
}

function hasIdentifier(value) {
  return Boolean(value.doi || value.pmid || value.pmcid);
}

function uniqueIdentifiers(identifiers) {
  const values = new Map();
  for (const identifier of identifiers) {
    const key = `${identifier.type}:${identifier.value}`;
    values.set(key, identifier);
  }
  return [...values.values()];
}

function identifiersOverlap(left, right) {
  return left.some((identifier) =>
    right.some((other) =>
      identifier.type === other.type && identifier.value === other.value
    )
  );
}

function buildIntegrityFindings(primaryRecords, relations, relatedRecords) {
  const findings = [];
  for (const entry of primaryRecords) {
    const directClassification = classifyRecord(entry.rawRecord, entry.record);
    if (directClassification) {
      findings.push(buildDirectFinding(entry, directClassification));
    }
  }

  for (const relation of relations) {
    const linkedRecord = findRelatedRecord(relation.relatedIdentifiers, relatedRecords);
    const isOriginal = relation.direction === "original_to_notice";
    const originalRecord = isOriginal ? relation.sourceRecord : linkedRecord?.record;
    const noticeRecord = isOriginal ? linkedRecord?.record : relation.sourceRecord;
    const classification = relationClassification(relation.kind, relation.direction);
    const noticeType = relationNoticeType(relation.kind);
    const originalPublicationIdentifiers = mergeIdentifiers(
      originalRecord ? recordIdentifiers(originalRecord) : [],
      isOriginal ? [] : identifiersFromHint(relation.relatedIdentifiers),
    );
    const noticeIdentifiers = mergeIdentifiers(
      noticeRecord ? recordIdentifiers(noticeRecord) : [],
      isOriginal ? identifiersFromHint(relation.relatedIdentifiers) : [],
    );
    findings.push({
      classification,
      typeOfEvidence: "provider_relationship",
      noticeType,
      originalPublicationIdentifiers,
      noticeIdentifiers,
      noticeTitle: noticeRecord?.title || null,
      noticePublicationDate: noticeRecord?.publicationDate || null,
      sourceProvider: noticeRecord?.sourceProvider || relation.sourceProvider,
      relationshipProvider: relation.sourceProvider,
      sourceUrl: noticeRecord?.sourceUrl || canonicalSourceUrl(noticeIdentifiers),
      relationshipToOriginal: relationshipDescription(relation),
      sourceRelationType: relation.rawType,
      reference: relation.reference,
      sourceRecord: noticeRecord || relation.sourceRecord,
      linkedOriginalRecord: originalRecord || null,
      integrityKind: relation.kind,
    });

    if (isOriginal && linkedRecord) {
      findings.push(buildLinkedNoticeFinding(linkedRecord, relation));
    }
  }

  return deduplicateFindings(findings);
}

function classifyRecord(rawRecord, record) {
  const publicationTypes = Array.isArray(rawRecord.publicationTypes)
    ? rawRecord.publicationTypes.join(" ")
    : rawRecord.publicationType || record.publicationType || "";
  const type = normalizeToken(publicationTypes);
  const title = normalizeToken(record.title);

  if (type.includes("retractedpublication") || /^retracted/.test(title)) {
    return {
      classification: "retracted_publication",
      noticeType: "retraction_notice",
      relationshipToOriginal: "The provider marks this publication as retracted.",
    };
  }
  if (type.includes("retractionofpublication") || type.includes("retractionnotice") ||
    /^(?:retraction|retracting|retracted notice)/.test(title)) {
    return {
      classification: "retraction_notice",
      noticeType: "retraction_notice",
      relationshipToOriginal: "This provider record identifies a retraction notice.",
    };
  }
  if (type.includes("expressionofconcern") || /^expressionofconcern/.test(title)) {
    return {
      classification: "expression_of_concern",
      noticeType: "expression_of_concern",
      relationshipToOriginal: "The provider identifies an expression-of-concern record.",
    };
  }
  if (type.includes("correctedandrepublished") || type.includes("updatedarticle") ||
    type.includes("republishedarticle") || /^(?:updated version|republished article)/.test(title)) {
    return {
      classification: "updated_or_republished_article",
      noticeType: "updated_or_republished_article",
      relationshipToOriginal: "The provider identifies an updated or republished article.",
    };
  }
  if (type.includes("publishederratur") || type.includes("correctionnotice") ||
    type.includes("erratum") || /^(?:correction|erratum|corrigendum)\b/.test(title)) {
    return {
      classification: "correction_notice",
      noticeType: "correction_notice",
      relationshipToOriginal: "This provider record identifies a correction notice.",
    };
  }
  return null;
}

function buildDirectFinding(entry, direct) {
  const record = entry.record;
  const identifiers = identifierObject(recordIdentifiers(record));
  const isNotice = [
    "retraction_notice",
    "correction_notice",
    "expression_of_concern",
  ].includes(direct.classification);
  return {
    classification: direct.classification,
    typeOfEvidence: "publication_metadata",
    noticeType: direct.noticeType,
    originalPublicationIdentifiers: isNotice
      ? { doi: null, pmid: null, pmcid: null }
      : identifiers,
    noticeIdentifiers: isNotice
      ? identifiers
      : { doi: null, pmid: null, pmcid: null },
    noticeTitle: isNotice ? record.title : null,
    noticePublicationDate: isNotice ? record.publicationDate : null,
    sourceProvider: entry.sourceProvider || record.sourceProvider,
    relationshipProvider: entry.sourceProvider || record.sourceProvider,
    sourceUrl: record.sourceUrl,
    relationshipToOriginal: direct.relationshipToOriginal,
    sourceRelationType: null,
    reference: null,
    sourceRecord: record,
    linkedOriginalRecord: null,
    integrityKind: integrityKindForStatus(direct.classification),
  };
}

function buildLinkedNoticeFinding(linkedRecord, relation) {
  const noticeClassification = {
    retraction: "retraction_notice",
    correction: "correction_notice",
    expression_of_concern: "expression_of_concern",
    updated_or_republished: "updated_or_republished_article",
  }[relation.kind];
  const record = linkedRecord.record;

  return {
    classification: noticeClassification,
    typeOfEvidence: "provider_relationship",
    noticeType: relationNoticeType(relation.kind),
    originalPublicationIdentifiers: identifierObject(recordIdentifiers(relation.sourceRecord)),
    noticeIdentifiers: identifierObject(recordIdentifiers(record)),
    noticeTitle: record.title,
    noticePublicationDate: record.publicationDate,
    sourceProvider: record.sourceProvider,
    relationshipProvider: relation.sourceProvider,
    sourceUrl: record.sourceUrl || canonicalSourceUrl(identifierObject(recordIdentifiers(record))),
    relationshipToOriginal: relationshipDescription(relation),
    sourceRelationType: relation.rawType,
    reference: relation.reference,
    sourceRecord: record,
    linkedOriginalRecord: relation.sourceRecord,
    integrityKind: relation.kind,
  };
}

function findRelatedRecord(identifiers, relatedRecords) {
  const values = identifiersFromHint(identifiers);
  if (values.length === 0) {
    return null;
  }
  return relatedRecords.find(({ record }) =>
    values.some((identifier) =>
      identifierValue(identifier.type, record[identifier.type]) === identifier.value
    )
  ) || null;
}

function identifiersFromHint(identifiers) {
  return ["doi", "pmid", "pmcid"]
    .filter((type) => identifiers[type])
    .map((type) => ({ type, value: identifiers[type] }));
}

function mergeIdentifiers(primary, fallback) {
  const result = { doi: null, pmid: null, pmcid: null };
  for (const identifier of [...fallback, ...primary]) {
    if (identifier.type && identifier.value) {
      result[identifier.type] = identifier.value;
    }
  }
  return result;
}

function identifierObject(identifiers) {
  return mergeIdentifiers([], identifiers);
}

function canonicalSourceUrl(identifiers) {
  if (identifiers.doi) {
    return `https://doi.org/${identifiers.doi}`;
  }
  if (identifiers.pmcid) {
    return `https://europepmc.org/articles/${identifiers.pmcid}`;
  }
  if (identifiers.pmid) {
    return `https://pubmed.ncbi.nlm.nih.gov/${identifiers.pmid}/`;
  }
  return null;
}

function relationClassification(kind, direction) {
  if (kind === "retraction") {
    return direction === "original_to_notice"
      ? "retracted_publication"
      : "retraction_notice";
  }
  if (kind === "correction") {
    return direction === "original_to_notice"
      ? "corrected_publication"
      : "correction_notice";
  }
  if (kind === "expression_of_concern") {
    return "expression_of_concern";
  }
  return "updated_or_republished_article";
}

function relationNoticeType(kind) {
  if (kind === "retraction") {
    return "retraction_notice";
  }
  if (kind === "correction") {
    return "correction_notice";
  }
  if (kind === "expression_of_concern") {
    return "expression_of_concern";
  }
  return "updated_or_republished_article";
}

function integrityKindForStatus(status) {
  if (status.includes("retraction")) {
    return "retraction";
  }
  if (status.includes("correction") || status.includes("corrected")) {
    return "correction";
  }
  if (status === "expression_of_concern") {
    return "expression_of_concern";
  }
  return "updated_or_republished";
}

function relationshipDescription(relation) {
  if (relation.kind === "retraction") {
    return relation.direction === "original_to_notice"
      ? "The original publication links to a separate retraction notice."
      : "The notice links to the original publication being retracted.";
  }
  if (relation.kind === "correction") {
    return relation.direction === "original_to_notice"
      ? "The publication links to a separate correction notice."
      : "The correction notice links to the original publication.";
  }
  if (relation.kind === "expression_of_concern") {
    return relation.direction === "original_to_notice"
      ? "The publication links to an expression-of-concern notice."
      : "The expression-of-concern record links to the original publication.";
  }
  return relation.direction === "original_to_notice"
    ? "The publication links to an updated or republished article."
    : "The updated or republished record links to the earlier publication.";
}

function deduplicateFindings(findings) {
  const seen = new Set();
  return findings.filter((finding) => {
    const key = [
      finding.relationshipProvider || finding.sourceProvider,
      finding.classification,
      finding.noticeType,
      identifierKey(finding.originalPublicationIdentifiers),
      identifierKey(finding.noticeIdentifiers),
    ].join("|");
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function findProviderDisagreements(findings) {
  const byNotice = new Map();
  for (const finding of findings) {
    if (finding.typeOfEvidence !== "provider_relationship") {
      continue;
    }
    const noticeKey = identifierKey(finding.noticeIdentifiers);
    if (!noticeKey) {
      continue;
    }
    const key = `${noticeKey}|${identifierKey(finding.originalPublicationIdentifiers)}`;
    const assertions = byNotice.get(key) || [];
    assertions.push(finding);
    byNotice.set(key, assertions);
  }

  return [...byNotice.values()]
    .filter((assertions) =>
      new Set(assertions.map((finding) => finding.noticeType)).size > 1
    )
    .map((assertions) => ({
      noticeIdentifiers: assertions[0].noticeIdentifiers,
      originalPublicationIdentifiers: assertions[0].originalPublicationIdentifiers,
      assertions: assertions.map((finding) => ({
        sourceProvider: finding.relationshipProvider,
        noticeType: finding.noticeType,
        relationship: finding.relationshipToOriginal,
        sourceRelationType: finding.sourceRelationType,
      })),
    }));
}

function identifierKey(identifiers) {
  if (!identifiers || !isRecord(identifiers)) {
    return "";
  }
  for (const type of ["doi", "pmid", "pmcid"]) {
    if (identifiers[type]) {
      return `${type}:${identifiers[type]}`;
    }
  }
  return "";
}

function selectIntegrityStatus(statuses, coverageComplete, disagreements) {
  if (disagreements.length) {
    return "unable_to_verify";
  }
  for (const status of STATUS_PRIORITY) {
    if (statuses.includes(status)) {
      return status;
    }
  }
  return coverageComplete
    ? "no_known_integrity_notice_found"
    : "unable_to_verify";
}

function normalizeToken(value) {
  return typeof value === "string"
    ? value.toLowerCase().replace(/[^a-z0-9]/g, "")
    : "";
}

function firstText(value) {
  if (typeof value === "string" || typeof value === "number") {
    return String(value).trim() || null;
  }
  return null;
}

function unique(values) {
  return [...new Set(values)];
}

function withTimeout(operation, timeoutMs, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(message);
      error.integrityTimeout = true;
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
