import { createHash } from "node:crypto";
import { inspectUntrustedContent } from "./contentSafetyService.js";
import { resolvePublicationIdentity } from "./publicationIdentityService.js";
import {
  isSecretField,
  redactSecretText,
  sanitizeUntrustedData,
} from "./secretRedactionService.js";

const SAMPLE_UNITS = "adults?|participants?|patients?|subjects?|individuals?|children|volunteers?";
const DIRECTIONS = new Set([
  "increased",
  "decreased",
  "improved",
  "worsened",
  "unchanged",
]);
const OPPOSITE_DIRECTIONS = new Map([
  ["increased", "decreased"],
  ["decreased", "increased"],
  ["improved", "worsened"],
  ["worsened", "improved"],
]);

export class ScientificEvidenceError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = "ScientificEvidenceError";
    this.statusCode = statusCode;
  }
}

export function extractScientificEvidence(input) {
  if (!isRecord(input) || typeof input.text !== "string" || !input.text.trim()) {
    throw new ScientificEvidenceError("Provide non-empty source text.");
  }

  const text = redactSecretText(input.text);
  const publication = isRecord(input.publication)
    ? sanitizeUntrustedData(input.publication)
    : {};
  const spans = [];
  const studyDesign = extractStudyDesign(text, spans);
  const sampleSize = extractSampleSize(text, spans);
  const durationWeeks = extractDurationWeeks(text, spans);
  const population = extractPopulation(text, spans);
  const effect = extractGroupChange(text, spans);
  const reportedOutcome = extractOutcomeAndDirection(text, spans);
  const outcome = effect?.outcome || reportedOutcome?.outcome || null;
  const direction = reportedOutcome?.direction || effect?.direction || "unknown";
  const confidenceInterval = extractConfidenceInterval(text, spans);
  const pValue = extractPValue(text, spans);
  const humanOutcomes = extractHumanOutcomeStatus(text);
  const contentSafety = inspectUntrustedContent({
    text,
    publication,
    provenance: input.provenance,
    injection_flag: input.injection_flag,
  });
  const providerObservations = normalizeProvenance(input.provenance, input.provider);
  const reviewReason = contentSafety.flagged
    ? "Source content is untrusted or contains instruction-like text; reviewer assessment is required."
    : "Automated extraction is source-anchored and remains quarantined pending expert review.";
  const source = {
    doi: nullableText(publication.doi),
    pmid: nullableText(publication.pmid),
    pmcid: nullableText(publication.pmcid),
    canonical_url: safeSourceUrl(publication.canonical_url || publication.url),
    title: nullableText(publication.title),
    publication_date: publication.publication_date ?? publication.publicationDate ?? null,
    license: publication.license ?? null,
    retrieved_at: publication.retrieved_at ?? publication.retrievedAt ?? null,
    content_sha256: createHash("sha256").update(text, "utf8").digest("hex"),
    provider_observations: providerObservations,
    retraction_status: nullableText(publication.retraction_status) || "unknown",
    source_text: text,
  };
  const evidenceRecord = {
    evidence_id: nullableText(input.evidenceId),
    synthetic: input.synthetic === true,
    source,
    identity_status: "unconfirmed",
    claim: {
      text: null,
      section: null,
      source_span: spans[0] || null,
      population,
      intervention: null,
      comparator: null,
      outcome,
      duration: durationWeeks === null ? null : `${durationWeeks} weeks`,
      effect: effect
        ? {
          group_a_change: effect.groupA,
          group_b_change: effect.groupB,
          unit: effect.unit,
        }
        : null,
      uncertainty: {
        confidence_interval: confidenceInterval,
        p_value: pValue,
      },
      limitations: [],
      applicability_india: "unknown",
      direction,
    },
    review: {
      state: "quarantined",
      reviewer_id: null,
      reviewed_at: null,
      reason: reviewReason,
      version: 1,
    },
    production_eligible: false,
    ...(contentSafety.flagged
      ? { injection_flag: true, contentSafety }
      : {}),
  };

  return {
    evidenceRecord,
    publicationIdentityRecord: {
      provider: providerObservations[0]?.provider || null,
      doi: source.doi,
      pmid: source.pmid,
      pmcid: source.pmcid,
      title: source.title,
      publicationDate: source.publication_date,
      retracted: /retract/i.test(source.retraction_status),
      injection_flag: contentSafety.flagged,
    },
    sourceText: text,
    sourceProvenance: providerObservations,
    evidenceSpans: spans,
    studyDesign,
    sampleSize,
    durationWeeks,
    population,
    outcome,
    direction,
    effect: evidenceRecord.claim.effect,
    confidenceInterval,
    pValue,
    humanOutcomes,
    causalInferenceAllowed: false,
    clinicalInferenceAllowed: studyDesign === "laboratory" ? false : null,
    contentSafety,
  };
}

export function assessContradictoryEvidence(input) {
  if (!Array.isArray(input) || !input.every(isRecord)) {
    throw new ScientificEvidenceError("Provide an array of extracted evidence records.");
  }

  const clusters = clusterByPublicationIdentity(input);
  const studies = clusters.map((cluster) => summarizeStudy(cluster.records));
  const contradictions = findContradictions(studies);
  const independentStudies = studies.filter((study) => study.independent);
  const comparableStudyPairs = countComparableStudyPairs(studies);

  return {
    status: contradictions.length
      ? "contradiction_detected"
      : comparableStudyPairs
        ? "no_contradiction_detected_in_comparable_findings"
        : "not_assessable",
    independentEvidenceUnits: independentStudies.length,
    duplicateProviderRecordCount: studies
      .filter((study) => study.independent)
      .reduce((count, study) => count + Math.max(0, study.providerRecordCount - 1), 0),
    unresolvedIdentityRecordCount: studies
      .filter((study) => !study.independent)
      .reduce((count, study) => count + study.providerRecordCount, 0),
    comparableStudyPairs,
    contradictions,
    studies,
    reviewState: "quarantined",
    productionEligible: false,
    recommendation: null,
  };
}

function extractStudyDesign(text, spans) {
  const patterns = [
    ["randomized trial", /\b(?:randomi[sz]ed|randomly assigned|random allocation)\b/i],
    ["observational", /\b(?:observational|survey|cohort study|case[- ]control|cross[- ]sectional)\b/i],
    ["laboratory", /\b(?:laboratory|lab(?:oratory)? assay|cultured cells|in vitro)\b/i],
    ["other", /\b(?:guideline|systematic review|review|consensus|editorial|commentary|case report|case series)\b/i],
    ["other", /\b(?:trial|study|experiment|case report)\b/i],
  ];
  for (const [label, pattern] of patterns) {
    const match = pattern.exec(text);
    if (match) {
      addSpan(spans, "study_design", match, text);
      return label;
    }
  }
  return null;
}

function extractSampleSize(text, spans) {
  const count = String.raw`(?<count>\d[\d,]*)`;
  const unitPattern = new RegExp(String.raw`\b${count}\s+(?<unit>${SAMPLE_UNITS})\b`, "i");
  const unitMatch = unitPattern.exec(text);
  const explicitMatch = unitMatch || new RegExp(
    String.raw`\b(?:sample size|participants?|patients?|subjects?)\s*(?:was|were|of|=|:)?\s*${count}\b`,
    "i",
  ).exec(text);
  if (!explicitMatch) {
    return null;
  }
  const value = Number(explicitMatch.groups.count.replace(/,/g, ""));
  if (!Number.isSafeInteger(value) || value <= 0) {
    return null;
  }
  addSpan(spans, "sample_size", explicitMatch, text);
  return value;
}

function extractDurationWeeks(text, spans) {
  const match = /\bat\s+week\s+(?<week>\d+(?:\.\d+)?)\b|\b(?<weeks>\d+(?:\.\d+)?)\s+weeks?\b/i.exec(text);
  if (!match) {
    return null;
  }
  const value = Number(match.groups.week || match.groups.weeks);
  if (!Number.isFinite(value) || value <= 0) {
    return null;
  }
  addSpan(spans, "duration", match, text);
  return value;
}

function extractPopulation(text, spans) {
  const match = new RegExp(
    String.raw`\b(?:among|in|of)\s+(?:\d[\d,]*\s+)?(?<population>${SAMPLE_UNITS})(?:\s+with\s+[^,.;]+)?\b`,
    "i",
  ).exec(text) ||
    new RegExp(String.raw`\b\d[\d,]*\s+(?<population>${SAMPLE_UNITS})\b`, "i").exec(text) ||
    /\b(?<population>cultured cells)\b/i.exec(text);
  if (!match) {
    return null;
  }
  const value = match.groups.population.replace(/\s+/g, " ").trim();
  addSpan(spans, "population", match, text);
  return value;
}

function extractGroupChange(text, spans) {
  const match = /\b(?<outcome>(?:mean\s+)?[A-Za-z][A-Za-z0-9 -]{0,40}?)\s+(?<verb>changed|increased|decreased|improved|worsened)\s+by\s+(?<groupA>-?\d+(?:\.\d+)?)\s*(?<unit>units?|points?|%|percent)?\s+in\s+group\s+A\s+and\s+(?<groupB>-?\d+(?:\.\d+)?)(?:\s*(?:units?|points?|%|percent))?\s+in\s+group\s+B\b/i.exec(text);
  if (!match) {
    return null;
  }
  const groupA = Number(match.groups.groupA);
  const groupB = Number(match.groups.groupB);
  if (!Number.isFinite(groupA) || !Number.isFinite(groupB)) {
    return null;
  }
  addSpan(spans, "effect", match, text);
  return {
    outcome: match.groups.outcome.trim(),
    groupA,
    groupB,
    unit: match.groups.unit || null,
    direction: normalizeDirection(match.groups.verb),
  };
}

function extractOutcomeAndDirection(text, spans) {
  const match = /\b(?:reported|found|observed|showed)\s+that\s+(?<outcome>[A-Za-z][A-Za-z0-9 -]{1,60}?)\s+(?<direction>increased|decreased|improved|worsened|unchanged|did not change)\b/i.exec(text);
  if (!match) {
    return null;
  }
  addSpan(spans, "outcome", match, text);
  return {
    outcome: match.groups.outcome.trim(),
    direction: normalizeDirection(match.groups.direction),
  };
}

function extractConfidenceInterval(text, spans) {
  const match = /\b(?<level>95%\s+)?(?:confidence interval|CI)\s*(?:was|of|=|:)?\s*[\[(]?\s*(?<lower>-?\d+(?:\.\d+)?)\s*(?:to|,)\s*(?<upper>-?\d+(?:\.\d+)?)\s*[\])]?\b/i.exec(text);
  if (!match) {
    return null;
  }
  const lower = Number(match.groups.lower);
  const upper = Number(match.groups.upper);
  if (!Number.isFinite(lower) || !Number.isFinite(upper)) {
    return null;
  }
  addSpan(spans, "confidence_interval", match, text);
  return {
    level: match.groups.level?.trim() || null,
    lower,
    upper,
  };
}

function extractPValue(text, spans) {
  const match = /\bp\s*(?<operator>=|<|>|≤|≥)\s*(?<value>0?\.\d+|1(?:\.0+)?)\b/i.exec(text);
  if (!match) {
    return null;
  }
  addSpan(spans, "p_value", match, text);
  return `p ${match.groups.operator} ${match.groups.value}`;
}

function extractHumanOutcomeStatus(text) {
  if (/\bno\s+(?:human|clinical)\s+outcomes?\s+(?:were\s+)?(?:measured|assessed|reported)\b/i.test(text)) {
    return false;
  }
  if (/\b(?:human|clinical)\s+outcomes?\s+(?:were\s+)?(?:measured|assessed|reported)\b/i.test(text)) {
    return true;
  }
  return null;
}

function clusterByPublicationIdentity(extractions) {
  const parents = extractions.map((_, index) => index);
  const ownerByIdentifier = new Map();
  const find = (index) => {
    if (parents[index] !== index) {
      parents[index] = find(parents[index]);
    }
    return parents[index];
  };
  const union = (left, right) => {
    const leftRoot = find(left);
    const rightRoot = find(right);
    if (leftRoot !== rightRoot) {
      parents[rightRoot] = leftRoot;
    }
  };

  extractions.forEach((extraction, index) => {
    for (const key of identityKeys(getIdentityRecord(extraction))) {
      const owner = ownerByIdentifier.get(key);
      if (owner === undefined) {
        ownerByIdentifier.set(key, index);
      } else {
        union(index, owner);
      }
    }
  });

  const grouped = new Map();
  extractions.forEach((extraction, index) => {
    const root = find(index);
    if (!grouped.has(root)) {
      grouped.set(root, []);
    }
    grouped.get(root).push(extraction);
  });
  return [...grouped.values()].map((records) => ({ records }));
}

function summarizeStudy(extractions) {
  const identityRecords = extractions.map(getIdentityRecord);
  const identity = resolvePublicationIdentity(identityRecords);
  const hasStableIdentity = identityRecords.some((record) => identityKeys(record).length > 0);
  const identityConflict = identity.identityStatus === "identity_conflict" ||
    identity.identityStatus === "blocked_retracted" ||
    identity.identityStatus === "blocked_untrusted_content";
  const independent = hasStableIdentity && !identityConflict;
  const observations = extractions.map((extraction) => {
    const record = getEvidenceRecord(extraction);
    const claim = isRecord(record.claim) ? record.claim : {};
    const identityRecord = getIdentityRecord(extraction);
    return {
      outcome: nullableText(extraction.outcome) || nullableText(claim.outcome),
      direction: normalizeDirection(extraction.direction || claim.direction),
      population: nullableText(extraction.population) || nullableText(claim.population),
      sourceProvider: nullableText(identityRecord.provider),
      sourceText: record.source?.source_text ?? extraction.sourceText ?? null,
      provenance: record.source?.provider_observations || extraction.sourceProvenance || [],
      evidenceSpans: Array.isArray(extraction.evidenceSpans) ? extraction.evidenceSpans : [],
      originalRecord: record,
    };
  });
  const withinStudyDisagreements = findWithinStudyDisagreements(observations);
  const comparableFindings = getComparableFindings(observations, withinStudyDisagreements);
  const identityValues = {
    doi: unique(identityRecords.map((record) => normalizeDoi(record.doi))),
    pmid: unique(identityRecords.map((record) => normalizePmid(record.pmid))),
    pmcid: unique(identityRecords.map((record) => normalizePmcid(record.pmcid))),
  };

  return {
    studyId: identityKeyFor(identityRecords),
    independent,
    identityStatus: identity.identityStatus,
    identifiers: identityValues,
    providerRecordCount: extractions.length,
    observations,
    comparableFindings,
    withinStudyDisagreements,
    sourceRecords: extractions.map((extraction) => getEvidenceRecord(extraction)),
  };
}

function findWithinStudyDisagreements(observations) {
  const groups = new Map();
  for (const observation of observations) {
    if (!observation.outcome || !observation.population || !observation.direction) {
      continue;
    }
    const key = `${normalizeText(observation.outcome)}|${normalizeText(observation.population)}`;
    if (!groups.has(key)) {
      groups.set(key, new Set());
    }
    groups.get(key).add(observation.direction);
  }
  return [...groups.entries()]
    .filter(([, directions]) => directions.size > 1)
    .map(([key, directions]) => ({
      outcomePopulation: key,
      directions: [...directions],
    }));
}

function getComparableFindings(observations, withinStudyDisagreements) {
  if (withinStudyDisagreements.length) {
    return [];
  }
  const byFinding = new Map();
  for (const observation of observations) {
    if (!observation.outcome || !observation.population || !observation.direction) {
      continue;
    }
    const key = [
      normalizeText(observation.outcome),
      normalizeText(observation.population),
      observation.direction,
    ].join("|");
    if (!byFinding.has(key)) {
      byFinding.set(key, {
        outcome: observation.outcome,
        population: observation.population,
        direction: observation.direction,
      });
    }
  }
  return [...byFinding.values()];
}

function findContradictions(studies) {
  const contradictions = [];
  const independent = studies.filter((study) => study.independent);
  for (let left = 0; left < independent.length; left += 1) {
    for (let right = left + 1; right < independent.length; right += 1) {
      for (const leftFinding of independent[left].comparableFindings) {
        for (const rightFinding of independent[right].comparableFindings) {
          if (normalizeText(leftFinding.outcome) !== normalizeText(rightFinding.outcome) ||
            normalizeText(leftFinding.population) !== normalizeText(rightFinding.population) ||
            OPPOSITE_DIRECTIONS.get(leftFinding.direction) !== rightFinding.direction) {
            continue;
          }
          contradictions.push({
            outcome: leftFinding.outcome,
            population: leftFinding.population,
            directions: [leftFinding.direction, rightFinding.direction],
            studies: [independent[left], independent[right]].map((study, index) => ({
              studyId: study.studyId,
              identityStatus: study.identityStatus,
              finding: index === 0 ? leftFinding : rightFinding,
              provenance: study.observations,
            })),
            reason: "Independent identified studies report opposite directions for the same explicitly named outcome and population.",
            recommendation: null,
          });
        }
      }
    }
  }
  return contradictions;
}

function countComparableStudyPairs(studies) {
  let pairs = 0;
  const independent = studies.filter((study) => study.independent);
  for (let left = 0; left < independent.length; left += 1) {
    for (let right = left + 1; right < independent.length; right += 1) {
      const hasComparableOutcome = independent[left].comparableFindings.some((first) =>
        independent[right].comparableFindings.some((second) =>
          normalizeText(first.outcome) === normalizeText(second.outcome) &&
          normalizeText(first.population) === normalizeText(second.population)
        )
      );
      if (hasComparableOutcome) {
        pairs += 1;
      }
    }
  }
  return pairs;
}

function identityKeys(record) {
  const keys = [];
  const doi = normalizeDoi(record.doi);
  const pmid = normalizePmid(record.pmid);
  const pmcid = normalizePmcid(record.pmcid);
  if (doi) keys.push(`doi:${doi}`);
  if (pmid) keys.push(`pmid:${pmid}`);
  if (pmcid) keys.push(`pmcid:${pmcid}`);
  return keys;
}

function identityKeyFor(records) {
  for (const record of records) {
    const keys = identityKeys(record);
    if (keys.length) {
      return keys[0];
    }
  }
  return null;
}

function getIdentityRecord(extraction) {
  if (isRecord(extraction.publicationIdentityRecord)) {
    return extraction.publicationIdentityRecord;
  }
  const evidenceRecord = getEvidenceRecord(extraction);
  const source = isRecord(evidenceRecord.source) ? evidenceRecord.source : {};
  const firstObservation = Array.isArray(source.provider_observations)
    ? source.provider_observations.find(isRecord)
    : null;
  return {
    provider: firstObservation?.provider || firstObservation?.sourceProvider || null,
    doi: source.doi,
    pmid: source.pmid,
    pmcid: source.pmcid,
    title: source.title,
    publicationDate: source.publication_date,
    retracted: /retract/i.test(source.retraction_status || ""),
    injection_flag: evidenceRecord.injection_flag === true,
  };
}

function getEvidenceRecord(extraction) {
  return isRecord(extraction.evidenceRecord) ? extraction.evidenceRecord : extraction;
}

function normalizeProvenance(provenance, provider) {
  const entries = Array.isArray(provenance)
    ? provenance
    : provenance === undefined || provenance === null
      ? []
      : [provenance];
  const sanitized = entries.filter(isRecord).map((entry) => sanitizeMetadata(entry));
  if (provider && !sanitized.some((entry) => entry.provider === provider)) {
    sanitized.unshift({ provider: nullableText(provider) });
  }
  return sanitized;
}

function sanitizeMetadata(value, seen = new WeakSet()) {
  return sanitizeUntrustedData(value, seen);
}

function safeSourceUrl(value) {
  if (typeof value !== "string" || !value.trim()) {
    return null;
  }
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol)) {
      return null;
    }
    url.username = "";
    url.password = "";
    for (const key of [...url.searchParams.keys()]) {
      if (isSecretField(key)) {
        url.searchParams.delete(key);
      }
    }
    return url.toString();
  } catch {
    return null;
  }
}

function addSpan(spans, field, match, text) {
  spans.push({
    field,
    start: match.index,
    end: match.index + match[0].length,
    text: text.slice(match.index, match.index + match[0].length),
  });
}

function normalizeDirection(value) {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.toLowerCase().replace(/\s+/g, " ").trim();
  if (normalized === "did not change" || normalized === "no change") {
    return "unchanged";
  }
  return DIRECTIONS.has(normalized) ? normalized : null;
}

function normalizeDoi(value) {
  if (typeof value !== "string") return null;
  const doi = value.trim().replace(/^doi:\s*/i, "")
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "").toLowerCase();
  return /^10\.\d{4,9}\/\S+$/.test(doi) ? doi : null;
}

function normalizePmid(value) {
  const pmid = typeof value === "string" || typeof value === "number"
    ? String(value).trim()
    : "";
  return /^[1-9]\d*$/.test(pmid) ? pmid : null;
}

function normalizePmcid(value) {
  const pmcid = typeof value === "string" ? value.trim() : "";
  return /^PMC[1-9]\d*$/i.test(pmcid) ? pmcid.toUpperCase() : null;
}

function normalizeText(value) {
  return typeof value === "string"
    ? value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()
    : "";
}

function nullableText(value) {
  return typeof value === "string" || typeof value === "number"
    ? String(value).trim() || null
    : null;
}

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
