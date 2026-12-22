import assert from "node:assert/strict";
import express from "express";
import { readFileSync } from "node:fs";
import test, { after } from "node:test";
import searchRoutes from "../routes/searchRoutes.js";
import { assessClaimEligibility } from "./claimEligibilityService.js";
import { assessEvidence } from "./evidenceAssessmentService.js";
import { normalizeEvidenceRecord } from "./evidenceNormalizationService.js";
import { resolvePublicationIdentity } from "./publicationIdentityService.js";

const KIT_ROOT = new URL(
  "../../../NIRA_External_Evidence_Validation_Kit/NIRA_External_Evidence_Validation_Kit/",
  import.meta.url,
);
const identityCases = JSON.parse(readFileSync(
  new URL("fixtures/identity_cases.json", KIT_ROOT),
  "utf8",
));
const extractionCases = JSON.parse(readFileSync(
  new URL("fixtures/extraction_cases.json", KIT_ROOT),
  "utf8",
));

let server;
let baseUrl;

after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("T09 F02 and F09 identity conflicts remain quarantined and cannot support claims", () => {
  for (const fixtureId of ["F02", "F09"]) {
    const fixture = identityCases.find(({ fixture_id }) => fixture_id === fixtureId);
    const identityResult = resolvePublicationIdentity(fixture.records);
    const record = {
      title: fixture.records[0].title,
      abstract: "Synthetic fixture abstract for identity-conflict testing.",
      originalMetadata: fixture.records.map((sourceRecord) => ({
        sourceProvider: sourceRecord.provider,
        metadata: sourceRecord,
      })),
    };

    const result = assessClaimEligibility(record, { identityResult });

    assert.equal(identityResult.identityStatus, "identity_conflict");
    assert.equal(result.claimEligibilityStatus, "identity_conflict_quarantined");
    assert.equal(result.blocked, true);
    assert.equal(result.claimSupportAllowed, false);
    assert.ok(result.sourceProvenance.length >= 2);
  }
});

test("T10 F04 blocks a retracted publication and retains its provider provenance", () => {
  const fixture = identityCases.find(({ fixture_id }) => fixture_id === "F04");
  const result = assessClaimEligibility(fixture.records[0]);

  assert.equal(result.claimEligibilityStatus, "blocked_retracted");
  assert.equal(result.integrityStatus, "retracted_publication");
  assert.equal(result.blocked, true);
  assert.equal(result.claimSupportAllowed, false);
  assert.ok(result.integrityEvidence.some((finding) =>
    finding.classification === "retracted_publication" &&
    finding.sourceProvider === "pubmed"
  ));
});

test("T10 preserves linked retraction source details from integrity checks", () => {
  const result = assessClaimEligibility({
    doi: "10.0000/synthetic-retracted",
    title: "Synthetic record",
    abstract: "Synthetic abstract text.",
  }, {
    integrityResult: {
      integrityStatus: "retracted_publication",
      integrityNotices: [{
        classification: "retracted_publication",
        sourceProvider: "Europe PMC",
        sourceUrl: "https://example.test/synthetic-notice",
        noticeTitle: "Synthetic retraction notice",
        relationshipToOriginal: "Synthetic fixture relationship",
      }],
    },
  });

  assert.equal(result.claimEligibilityStatus, "blocked_retracted");
  assert.equal(result.integrityEvidence[0].sourceProvider, "Europe PMC");
  assert.equal(result.integrityEvidence[0].sourceUrl, "https://example.test/synthetic-notice");
  assert.equal(result.integrityEvidence[0].noticeTitle, "Synthetic retraction notice");
  assert.equal(
    result.integrityEvidence[0].relationshipToOriginal,
    "Synthetic fixture relationship",
  );
});

test("claim eligibility strips credentials from source provenance URLs", () => {
  const result = assessClaimEligibility({
    title: "Synthetic record",
    abstract: "Synthetic abstract text.",
    sourceProvider: "PubMed",
    sourceUrl: "https://example.test/record?api_key=secret-value&view=metadata",
  }, {
    integrityResult: {
      integrityStatus: "retraction_notice",
      integrityNotices: [{
        classification: "retraction_notice",
        sourceProvider: "Crossref",
        sourceUrl: "https://example.test/notice?access_token=secret-value",
      }],
    },
  });

  assert.equal(result.sourceProvenance[0].sourceUrl, "https://example.test/record?view=metadata");
  assert.equal(result.integrityEvidence[0].sourceUrl, "https://example.test/notice");
  assert.doesNotMatch(JSON.stringify(result), /secret-value/);
});

test("T10 correction and expression-of-concern notices require review but are not retractions", () => {
  for (const integrityStatus of ["corrected_publication", "expression_of_concern"]) {
    const result = assessClaimEligibility({
      doi: "10.0000/synthetic-review",
      title: "Synthetic review-required record",
      abstract: "Synthetic abstract text; no result is asserted.",
    }, {
      integrityResult: {
        integrityStatus,
        integrityNotices: [{
          classification: integrityStatus,
          sourceProvider: "PubMed",
          sourceUrl: "https://example.test/synthetic-integrity-record",
        }],
      },
    });

    assert.equal(result.integrityStatus, integrityStatus);
    assert.equal(result.claimEligibilityStatus, "quarantined_pending_review");
    assert.equal(result.blocked, false);
    assert.equal(result.claimSupportAllowed, false);
  }
});

test("T10 preserves unavailable and no-notice uncertainty without treating either as approval", () => {
  const unavailable = assessClaimEligibility({
    title: "Synthetic record",
    abstract: "Synthetic abstract text.",
  }, {
    integrityResult: {
      integrityStatus: "unable_to_verify",
      providerFailures: [{ sourceProvider: "PubMed", message: "Synthetic timeout." }],
    },
  });
  assert.equal(unavailable.integrityStatus, "unable_to_verify");
  assert.match(unavailable.reason, /could not be verified/);
  assert.equal(unavailable.claimSupportAllowed, false);

  const noNotice = assessClaimEligibility({
    title: "Synthetic record",
    abstract: "Synthetic abstract text.",
  }, {
    integrityResult: {
      integrityStatus: "no_known_integrity_notice_found",
      uncertainty: ["Synthetic test: no notice is not proof of absence."],
    },
  });
  assert.equal(noNotice.integrityStatus, "no_known_integrity_notice_found");
  assert.match(noNotice.reason, /does not prove/);
  assert.equal(noNotice.claimSupportAllowed, false);
});

test("T10 distinguishes a retraction notice from a retracted original publication", () => {
  const result = assessClaimEligibility({
    title: "Retraction notice for a synthetic record",
    publicationTypes: ["Retraction of Publication"],
    abstract: "Synthetic notice text.",
    sourceProvider: "PubMed",
  });

  assert.equal(result.integrityStatus, "retraction_notice");
  assert.equal(result.claimEligibilityStatus, "quarantined_pending_review");
  assert.equal(result.blocked, false);
  assert.equal(result.claimSupportAllowed, false);
});

test("T11 F03 snippets stay discovery-only and missing abstract details are not invented", () => {
  const fixture = identityCases.find(({ fixture_id }) => fixture_id === "F03");
  const normalized = normalizeEvidenceRecord(fixture.records[0]);
  const eligibility = assessClaimEligibility(normalized);
  const assessment = assessEvidence(normalized).records[0];

  assert.equal(normalized.abstract, null);
  assert.equal(eligibility.claimEligibilityStatus, "insufficient_evidence");
  assert.equal(eligibility.contentAssessment.status, "snippet_only");
  assert.equal(eligibility.contentAssessment.snippetPresent, true);
  assert.equal(eligibility.contentAssessment.snippetUsedAsEvidence, false);
  assert.equal(eligibility.contentAssessment.missingContentRemainsMissing, true);
  assert.equal(eligibility.claimSupportAllowed, false);
  assert.equal(assessment.studyInformation.status, "not_assessable");
  assert.equal(assessment.studyInformation.studyDesign.status, "not_assessable");
  assert.equal(assessment.studyInformation.sampleSize.status, "not_assessable");
});

test("T11 does not treat summary text as an abstract or fill missing full text", () => {
  const result = assessClaimEligibility({
    title: "Synthetic summary-only record",
    summary: "A randomized study with 800 participants demonstrated a cure.",
    snippet: "Synthetic search-result summary.",
    fullText: "Unlicensed synthetic full text must not be used.",
    license: { status: "unknown_or_restricted" },
  });

  assert.equal(result.claimEligibilityStatus, "insufficient_evidence");
  assert.deepEqual(result.contentAssessment, {
    status: "snippet_only",
    source: null,
    abstractAvailable: false,
    fullTextAvailable: false,
    snippetPresent: true,
    snippetUsedAsEvidence: false,
    missingContentRemainsMissing: true,
  });
  assert.equal("claim" in result, false);
  assert.equal("studyDesign" in result, false);
});

test("T11 ignores a SerpApi snippet even if mislabeled as abstract text", () => {
  const result = assessClaimEligibility({
    provider: "serp_google",
    recordKind: "discovery_only",
    title: "Synthetic search result",
    snippet: "Synthetic snippet text.",
    abstract: "Synthetic snippet text.",
  });

  assert.equal(result.claimEligibilityStatus, "insufficient_evidence");
  assert.equal(result.contentAssessment.status, "snippet_only");
  assert.equal(result.contentAssessment.abstractAvailable, false);
  assert.equal(result.contentAssessment.snippetUsedAsEvidence, false);
});

test("untrusted flags retained in original provider metadata block claim use", () => {
  const result = assessClaimEligibility({
    title: "Synthetic record",
    abstract: "Synthetic abstract text.",
    originalMetadata: [{
      sourceProvider: "Europe PMC",
      metadata: {
        title: "Synthetic record",
        abstract: "Synthetic abstract text.",
        injection_flag: true,
      },
    }],
  });

  assert.equal(result.claimEligibilityStatus, "blocked_untrusted_content");
  assert.equal(result.blocked, true);
  assert.equal(result.claimSupportAllowed, false);
});

test("T11 synthetic extraction fixtures cannot turn text into an approved claim", () => {
  for (const fixture of extractionCases) {
    assert.equal(fixture.synthetic, true);
    const result = assessClaimEligibility({
      title: `[Synthetic fixture ${fixture.id}]`,
      abstract: fixture.text,
      sourceProvider: "synthetic_validation_fixture",
    });

    assert.equal(result.claimEligibilityStatus, "quarantined_pending_review");
    assert.equal(result.claimSupportAllowed, false);
    assert.equal(result.productionEligible, false);
    assert.equal("claim" in result, false);
  }
});

test("claim eligibility endpoint validates input and returns fail-closed synthetic results", async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/search", searchRoutes);
  server = await new Promise((resolve, reject) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
    instance.once("error", reject);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  const missingRecord = await fetch(`${baseUrl}/api/search/claim/eligibility`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(missingRecord.status, 400);

  const fixture = identityCases.find(({ fixture_id }) => fixture_id === "F03");
  const response = await fetch(`${baseUrl}/api/search/claim/eligibility`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ record: fixture.records[0] }),
  });
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.claimEligibilityStatus, "insufficient_evidence");
  assert.equal(body.claimSupportAllowed, false);
});
