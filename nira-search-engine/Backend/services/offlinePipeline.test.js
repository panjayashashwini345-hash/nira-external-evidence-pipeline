import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { after } from "node:test";
import { detectDuplicatePublications } from "./duplicateDetectionService.js";
import { assessEvidence } from "./evidenceAssessmentService.js";
import {
  normalizeEvidenceRecord,
  normalizeEvidenceRecords,
} from "./evidenceNormalizationService.js";
import { checkPublicationIntegrity } from "./publicationIntegrityService.js";
import {
  normalizeVerificationDoi,
  verifyPublication,
} from "./publicationVerificationService.js";
import { searchEvidenceWithFallback } from "./providerOrchestrationService.js";

function readFixture(name) {
  return JSON.parse(readFileSync(
    new URL(`../test-data/offline/${name}.json`, import.meta.url),
    "utf8",
  ));
}

const fixtures = {
  pubmed: readFixture("pubmed"),
  europepmc: readFixture("europepmc"),
  crossref: readFixture("crossref"),
  indianDermatology: readFixture("indian-dermatology"),
  serpapi: readFixture("serpapi"),
};
const DOI = "10.9999/nira-offline-fixture-001";
const ORIGINAL_PMID = "99999001";
const CORRECTION_PMID = "99999002";
const CONCERN_PMID = "99999003";

let externalFetchAttempts = 0;
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => {
  externalFetchAttempts += 1;
  throw new Error("Offline suite blocked an external fetch request.");
};
after(() => {
  globalThis.fetch = originalFetch;
  assert.equal(externalFetchAttempts, 0, "offline tests must not make HTTP requests");
});

function fixtureProviderSearchers(overrides = {}) {
  return {
    serpapi: async () => ({
      totalFound: fixtures.serpapi.results.length,
      records: fixtures.serpapi.results,
    }),
    pubmed: async () => ({ totalFound: 1, records: [fixtures.pubmed.record] }),
    europepmc: async () => ({ totalFound: 1, records: [fixtures.europepmc.record] }),
    crossref: async () => ({ totalFound: 1, records: [fixtures.crossref.record] }),
    "indian-dermatology": async () => ({
      totalFound: 1,
      records: [fixtures.indianDermatology.record],
    }),
    ...overrides,
  };
}

function fixtureVerificationProviders() {
  return {
    pubmed: async (pmids) => ({
      articles: pmids.includes(ORIGINAL_PMID) ? [fixtures.pubmed.record] : [],
    }),
    europepmc: async (identifiers) => ({
      articles: identifiers.some(({ type, value }) =>
        type === "doi" && normalizeVerificationDoi(value) === DOI
      ) ? [fixtures.europepmc.record] : [],
    }),
    crossref: async (dois) => ({
      articles: dois.some((doi) => normalizeVerificationDoi(doi) === DOI)
        ? [fixtures.crossref.record]
        : [],
    }),
  };
}

function integrityProviders(records) {
  const allRecords = Array.isArray(records) ? records : [records];
  return {
    pubmed: async () => ({ articles: allRecords }),
    europepmc: async () => ({ articles: allRecords }),
    crossref: async () => ({ articles: allRecords }),
  };
}

test("offline fixture files are explicitly synthetic and provider-specific", () => {
  for (const fixture of Object.values(fixtures)) {
    assert.match(fixture.fixtureLabel, /SYNTHETIC OFFLINE TEST FIXTURE/);
  }
  assert.match(fixtures.pubmed.record.title, /^\[OFFLINE TEST FIXTURE\]/);
  assert.match(fixtures.europepmc.record.sourceUrl, /^https:\/\/fixtures\.invalid\//);
  assert.match(fixtures.crossref.record.title, /Synthetic/);
  assert.match(fixtures.indianDermatology.record.sourceUrl, /^https:\/\/fixtures\.invalid\//);
  assert.match(fixtures.serpapi.results[0].snippet, /SYNTHETIC TEST TEXT ONLY/);
});

test("runs a successful five-provider search offline and preserves normalized provenance", async () => {
  const result = await searchEvidenceWithFallback("synthetic skin barrier", {
    providers: "all",
    limit: 10,
    timeoutMs: 1000,
    retries: 0,
    providerSearchers: fixtureProviderSearchers(),
  });

  assert.equal(result.overallStatus, "success");
  assert.equal(result.providers.length, 5);
  assert.ok(result.providers.every(({ status }) => status === "success"));
  const publication = result.records.find((record) =>
    normalizeVerificationDoi(record.doi) === DOI
  );
  assert.ok(publication);
  assert.equal(publication.originalMetadata.length, 4);
  assert.deepEqual(
    new Set(publication.originalMetadata.map(({ sourceProvider }) => sourceProvider)),
    new Set(["PubMed", "Europe PMC", "Crossref", "Indian Dermatology Discovery"]),
  );
  assert.ok(publication.sourceRecordUrls.every((url) => url.startsWith("https://fixtures.invalid/")));
  const searchListing = result.records.find((record) =>
    record.sourceProvider === "SerpApi"
  );
  assert.ok(searchListing);
  assert.equal(searchListing.doi, null);
});

test("retains partial results when a provider fails and another times out", async () => {
  const result = await searchEvidenceWithFallback("synthetic skin barrier", {
    providers: ["pubmed", "europepmc", "crossref"],
    limit: 5,
    timeoutMs: 100,
    retries: 0,
    providerSearchers: fixtureProviderSearchers({
      europepmc: () => new Promise(() => {}),
      crossref: async () => {
        throw new Error("Synthetic fixture upstream HTTP 503 failure.");
      },
    }),
  });

  assert.equal(result.overallStatus, "partial_success");
  assert.equal(result.records.length, 1);
  assert.equal(result.records[0].pmid, ORIGINAL_PMID);
  assert.equal(result.providers.find(({ provider }) => provider === "pubmed").status, "success");
  assert.equal(result.providers.find(({ provider }) => provider === "europepmc").status, "timeout");
  assert.equal(result.providers.find(({ provider }) => provider === "crossref").errorCategory, "server_error");
});

test("reports malformed provider responses without losing other fixture results", async () => {
  const result = await searchEvidenceWithFallback("synthetic skin barrier", {
    providers: ["pubmed", "crossref"],
    timeoutMs: 1000,
    retries: 0,
    providerSearchers: fixtureProviderSearchers({
      crossref: async () => ({ malformed: true }),
    }),
  });

  assert.equal(result.overallStatus, "partial_success");
  assert.equal(result.records.length, 1);
  assert.equal(result.providers.find(({ provider }) => provider === "crossref").errorCategory, "malformed_response");
});

test("normalizes DOI URLs and prefixes while preserving incomplete metadata safely", () => {
  assert.equal(normalizeVerificationDoi(`  HTTPS://doi.org/${DOI.toUpperCase()} `), DOI);
  assert.equal(normalizeVerificationDoi(` DOI: ${DOI.toUpperCase()} `), DOI);

  const normalized = normalizeEvidenceRecords([
    fixtures.pubmed.record,
    fixtures.europepmc.record,
    fixtures.crossref.record,
    fixtures.indianDermatology.record,
  ]);
  assert.equal(normalized.length, 4);
  assert.ok(normalized.every((record) => normalizeVerificationDoi(record.doi) === DOI));

  const incomplete = normalizeEvidenceRecord(fixtures.pubmed.incompleteRecord);
  const assessment = assessEvidence(incomplete).records[0];
  assert.notEqual(assessment.assessmentCategory, "strong_metadata");
  assert.ok(assessment.publicationAssessment.missingInformation.some((item) =>
    /abstract is unavailable/i.test(item)
  ));
  assert.equal(assessment.studyInformation.status, "not_assessable");
});

test("verifies the synthetic publication across PubMed, Europe PMC, and Crossref", async () => {
  const result = await verifyPublication(
    { doi: `doi: ${DOI.toUpperCase()}` },
    { providers: fixtureVerificationProviders() },
  );

  assert.equal(result.status, "verified");
  assert.equal(result.identity.basis, "doi");
  assert.equal(result.providers.length, 3);
  assert.ok(result.providers.every(({ status }) => status === "available"));
  assert.equal(result.comparisons.find(({ field }) => field === "title").matches, true);
  assert.equal(result.comparisons.find(({ field }) => field === "doi").matches, true);
});

test("detects exact synthetic cross-provider duplicates without discarding source records", () => {
  const result = detectDuplicatePublications([
    { ...fixtures.pubmed.record, sourceProvider: "PubMed" },
    { ...fixtures.europepmc.record, sourceProvider: "Europe PMC" },
    { ...fixtures.crossref.record, sourceProvider: "Crossref" },
    {
      ...fixtures.indianDermatology.record,
      sourceProvider: "Indian Dermatology Discovery",
    },
  ]);
  const group = result.duplicateGroups.find(({ classification }) =>
    classification === "exact_duplicate"
  );

  assert.ok(group);
  assert.equal(group.recordIdentifiers.length, 4);
  assert.deepEqual(
    new Set(group.sourceProviders),
    new Set(["PubMed", "Europe PMC", "Crossref", "Indian Dermatology Discovery"]),
  );
  assert.equal(result.records.length, 4);
});

test("integrity fixtures distinguish retracted publications, correction notices, and expressions of concern", async () => {
  const retracted = fixtures.pubmed.integrityScenarios.retractedPublication;
  const retractedResult = await checkPublicationIntegrity(
    { doi: DOI },
    { providers: integrityProviders(retracted) },
  );
  assert.equal(retractedResult.integrityStatus, "retracted_publication");

  const correctionNotice = fixtures.pubmed.integrityScenarios.correctionNotice;
  const correctionResult = await checkPublicationIntegrity(
    { pmid: CORRECTION_PMID },
    {
      providers: integrityProviders([
        correctionNotice,
        fixtures.pubmed.record,
      ]),
    },
  );
  assert.ok(correctionResult.integrityNotices.some((notice) =>
    notice.classification === "correction_notice" &&
    notice.noticeIdentifiers.pmid === CORRECTION_PMID
  ));

  const concernArticle = fixtures.pubmed.integrityScenarios.expressionOfConcernPublication;
  const concernNotice = fixtures.pubmed.integrityScenarios.expressionOfConcernNotice;
  const concernResult = await checkPublicationIntegrity(
    { doi: DOI },
    { providers: integrityProviders([concernArticle, concernNotice]) },
  );
  assert.equal(concernResult.integrityStatus, "expression_of_concern");
});

test("runs the complete offline pipeline through assessment with no known notice", async () => {
  const search = await searchEvidenceWithFallback("synthetic skin barrier", {
    providers: "all",
    limit: 10,
    timeoutMs: 1000,
    retries: 0,
    providerSearchers: fixtureProviderSearchers(),
  });
  const records = normalizeEvidenceRecords(search.records);
  const publication = records.find((record) =>
    normalizeVerificationDoi(record.doi) === DOI
  );
  assert.ok(publication);

  const verification = await verifyPublication(
    { doi: DOI },
    { providers: fixtureVerificationProviders() },
  );
  const duplicates = detectDuplicatePublications(search.records);
  const integrity = await checkPublicationIntegrity(
    { doi: DOI },
    { providers: integrityProviders(fixtures.pubmed.record) },
  );
  const assessment = assessEvidence(publication, {
    duplicateResults: duplicates,
    integrityResults: integrity,
  });

  assert.equal(verification.status, "verified");
  assert.ok(duplicates.duplicateGroups.some(({ classification }) =>
    classification === "exact_duplicate"
  ));
  assert.equal(integrity.integrityStatus, "no_known_integrity_notice_found");
  assert.equal(assessment.records[0].integrityAssessment.status, "no_known_integrity_notice_found");
  assert.equal(assessment.records[0].duplicateAssessment.isDuplicate, true);
  assert.notEqual(assessment.records[0].assessmentCategory, "insufficient_information");
  assert.equal(assessment.records[0].scientificStudyQuality.status, "not_assessed");
});
