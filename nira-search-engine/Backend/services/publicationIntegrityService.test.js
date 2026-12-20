import assert from "node:assert/strict";
import test from "node:test";
import { checkPublicationIntegrity } from "./publicationIntegrityService.js";

const DOI = "10.1234/nira.integrity.2024";
const NOTICE_DOI = "10.1234/nira.notice.2024";
const PMID = "12345678";
const NOTICE_PMID = "87654321";
const BASE_RECORD = {
  doi: DOI,
  pmid: PMID,
  title: "A study of publication integrity",
  authors: [{ name: "Ada Lovelace" }],
  journal: "Journal of Evidence",
  publicationDate: { year: "2024", month: "03", day: "05" },
  publicationTypes: ["Journal Article"],
  integrityRelations: [],
};

function providerMocks(records = {}, overrides = {}) {
  const pubmedRecords = records.pubmed || [];
  const europeRecords = records.europepmc || [];
  const crossrefRecords = records.crossref || [];

  return {
    pubmed: async (pmids) => ({
      articles: pubmedRecords.filter((record) => pmids.includes(record.pmid)),
    }),
    europepmc: async (identifiers) => ({
      articles: europeRecords.filter((record) =>
        identifiers.some(({ type, value }) =>
          String(record[type] || "").toLowerCase() === value.toLowerCase()
        )
      ),
    }),
    crossref: async (dois) => ({
      articles: crossrefRecords.filter((record) =>
        dois.some((doi) => record.doi?.toLowerCase() === doi.toLowerCase())
      ),
    }),
    ...overrides,
  };
}

function samePublicationRecords(overrides = {}) {
  const target = { ...BASE_RECORD, ...overrides };
  return {
    pubmed: [target],
    europepmc: [target],
    crossref: [target],
  };
}

function findFinding(result, classification) {
  return result.integrityNotices.find((notice) => notice.classification === classification);
}

test("classifies an article marked as retracted", async () => {
  const retracted = {
    ...BASE_RECORD,
    publicationTypes: ["Retracted Publication"],
  };
  const result = await checkPublicationIntegrity(
    { doi: DOI },
    { providers: providerMocks({
      pubmed: [retracted],
      europepmc: [retracted],
      crossref: [{ ...retracted, title: `RETRACTED: ${retracted.title}` }],
    }) },
  );

  assert.equal(result.integrityStatus, "retracted_publication");
  assert.ok(findFinding(result, "retracted_publication"));
});

test("distinguishes a retraction notice from the retracted article", async () => {
  const notice = {
    ...BASE_RECORD,
    doi: NOTICE_DOI,
    pmid: NOTICE_PMID,
    title: "Retraction of: A study of publication integrity",
    publicationTypes: ["Retraction of Publication"],
    integrityRelations: [{
      type: "RetractionOf",
      relatedPmid: PMID,
      reference: "Retraction of PMID 12345678",
    }],
  };
  const original = { ...BASE_RECORD, integrityRelations: [] };
  const records = {
    pubmed: [notice, original],
    europepmc: [notice, original],
    crossref: [notice],
  };
  const result = await checkPublicationIntegrity(
    { pmid: NOTICE_PMID },
    { providers: providerMocks(records) },
  );
  const finding = result.integrityNotices.find((noticeResult) =>
    noticeResult.classification === "retraction_notice" &&
    noticeResult.typeOfEvidence === "provider_relationship"
  );

  assert.ok(finding);
  assert.equal(finding.originalPublicationIdentifiers.pmid, PMID);
  assert.equal(finding.noticeIdentifiers.pmid, NOTICE_PMID);
});

test("classifies a correction notice and links its original publication", async () => {
  const notice = {
    ...BASE_RECORD,
    doi: NOTICE_DOI,
    pmid: NOTICE_PMID,
    title: "Erratum for: A study of publication integrity",
    publicationTypes: ["Published Erratum"],
    integrityRelations: [{
      type: "ErratumFor",
      relatedPmid: PMID,
      reference: "Erratum for PMID 12345678",
    }],
  };
  const original = { ...BASE_RECORD, integrityRelations: [] };
  const result = await checkPublicationIntegrity(
    { pmid: NOTICE_PMID },
    { providers: providerMocks({
      pubmed: [notice, original],
      europepmc: [notice, original],
      crossref: [notice],
    }) },
  );
  const finding = result.integrityNotices.find((noticeResult) =>
    noticeResult.classification === "correction_notice" &&
    noticeResult.typeOfEvidence === "provider_relationship"
  );

  assert.ok(finding);
  assert.equal(finding.originalPublicationIdentifiers.pmid, PMID);
  assert.equal(finding.noticeTitle, notice.title);
});

test("reports expression-of-concern relationships", async () => {
  const target = {
    ...BASE_RECORD,
    integrityRelations: [{
      type: "ExpressionOfConcernIn",
      relatedPmid: NOTICE_PMID,
      reference: "Expression of concern for PMID 87654321",
    }],
  };
  const result = await checkPublicationIntegrity(
    { doi: DOI },
    { providers: providerMocks({
      pubmed: [target],
      europepmc: [target],
      crossref: [{ ...target, integrityRelations: [] }],
    }) },
  );

  assert.equal(result.integrityStatus, "expression_of_concern");
  assert.ok(findFinding(result, "expression_of_concern"));
});

test("reports no known notice only when all primary sources were checked", async () => {
  const result = await checkPublicationIntegrity(
    { doi: DOI },
    { providers: providerMocks(samePublicationRecords()) },
  );

  assert.equal(result.integrityStatus, "no_known_integrity_notice_found");
  assert.equal(result.coverageStatus, "complete");
  assert.match(result.uncertainty.join(" "), /does not prove/i);
});

test("rejects missing and malformed identifiers", async () => {
  await assert.rejects(() => checkPublicationIntegrity({}), /at least one DOI, PMID, or PMCID/i);
  await assert.rejects(() => checkPublicationIntegrity({ pmid: "not-a-pmid" }), /valid positive numeric PMID/i);
});

test("reports conflicting provider relationships without choosing one silently", async () => {
  const pubmedTarget = {
    ...BASE_RECORD,
    integrityRelations: [{
      type: "RetractionIn",
      relatedPmid: NOTICE_PMID,
      reference: "Retraction notice PMID 87654321",
    }],
  };
  const europeTarget = {
    ...BASE_RECORD,
    integrityRelations: [{
      type: "ErratumIn",
      relatedPmid: NOTICE_PMID,
      reference: "Correction notice PMID 87654321",
    }],
  };
  const notice = {
    ...BASE_RECORD,
    pmid: NOTICE_PMID,
    doi: null,
    publicationTypes: ["Journal Article"],
  };
  const result = await checkPublicationIntegrity(
    { doi: DOI },
    { providers: providerMocks({
      pubmed: [pubmedTarget, notice],
      europepmc: [europeTarget, notice],
      crossref: [{ ...BASE_RECORD, integrityRelations: [] }],
    }) },
  );

  assert.equal(result.integrityStatus, "unable_to_verify");
  assert.ok(result.providerDisagreements.length > 0);
  assert.deepEqual(
    new Set(result.providerDisagreements[0].assertions.map(({ sourceProvider }) => sourceProvider)),
    new Set(["PubMed", "Europe PMC"]),
  );
});

test("reports provider failures, timeouts, and malformed responses as incomplete coverage", async () => {
  const failed = await checkPublicationIntegrity(
    { doi: DOI },
    {
      providers: providerMocks(samePublicationRecords(), {
        crossref: async () => { throw new Error("upstream unavailable"); },
      }),
    },
  );
  assert.equal(failed.integrityStatus, "unable_to_verify");
  assert.equal(failed.providerResults.find(({ sourceProvider }) => sourceProvider === "Crossref").status, "unavailable");

  const timedOut = await checkPublicationIntegrity(
    { doi: DOI },
    {
      timeoutMs: 5,
      providers: {
        europepmc: () => new Promise(() => {}),
        crossref: () => new Promise(() => {}),
      },
    },
  );
  assert.equal(timedOut.integrityStatus, "unable_to_verify");
  assert.ok(timedOut.providerFailures.some(({ message }) => /timed out/i.test(message)));

  const malformed = await checkPublicationIntegrity(
    { doi: DOI },
    {
      providers: providerMocks(samePublicationRecords(), {
        europepmc: async () => ({ malformed: true }),
      }),
    },
  );
  assert.equal(malformed.providerResults.find(({ sourceProvider }) => sourceProvider === "Europe PMC").status, "malformed_response");
  assert.equal(malformed.integrityStatus, "unable_to_verify");
});

test("retains linked notice metadata and the provider relationship provenance", async () => {
  const target = {
    ...BASE_RECORD,
    integrityRelations: [{
      type: "RetractionIn",
      relatedPmid: NOTICE_PMID,
      reference: "Retraction notice PMID 87654321",
    }],
  };
  const notice = {
    ...BASE_RECORD,
    pmid: NOTICE_PMID,
    doi: NOTICE_DOI,
    title: "Retraction of the study",
    publicationDate: { year: "2025", month: "01", day: "10" },
    publicationTypes: ["Retraction of Publication"],
    integrityRelations: [{
      type: "RetractionOf",
      relatedPmid: PMID,
      reference: "Retraction of PMID 12345678",
    }],
  };
  const result = await checkPublicationIntegrity(
    { doi: DOI },
    { providers: providerMocks({
      pubmed: [target, notice],
      europepmc: [target, notice],
      crossref: [{ ...target, integrityRelations: [] }, notice],
    }) },
  );
  const finding = result.integrityNotices.find((noticeResult) =>
    noticeResult.typeOfEvidence === "provider_relationship" &&
    noticeResult.noticeIdentifiers.pmid === NOTICE_PMID
  );

  assert.ok(finding);
  assert.equal(finding.noticeTitle, notice.title);
  assert.deepEqual(finding.noticePublicationDate, notice.publicationDate);
  assert.equal(finding.linkedOriginalRecord.pmid, PMID);
  assert.ok(result.integrityNotices.some((noticeResult) =>
    noticeResult.classification === "retraction_notice" &&
    noticeResult.noticeIdentifiers.pmid === NOTICE_PMID
  ));
});
