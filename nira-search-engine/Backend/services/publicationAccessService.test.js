import assert from "node:assert/strict";
import test from "node:test";
import { normalizeEvidenceRecord } from "./evidenceNormalizationService.js";
import { assessPublicationAccess } from "./publicationAccessService.js";

test("T22 identifies open-access metadata and preserves an explicitly storable license", () => {
  const record = normalizeEvidenceRecord({
    provider: "Synthetic Europe PMC",
    doi: "10.9999/nira-t22-open",
    title: "Synthetic open-access fixture",
    isOpenAccess: true,
    license: {
      declaration: "CC BY 4.0",
      url: "https://creativecommons.org/licenses/by/4.0/",
    },
    fullText: "SYNTHETIC FULL TEXT - permitted fixture",
  });

  assert.equal(record.accessAssessment.status, "open_access");
  assert.equal(record.accessAssessment.fullTextStorageAllowed, true);
  assert.equal(record.originalMetadata[0].metadata.license.declaration, "CC BY 4.0");
  assert.equal(
    record.originalMetadata[0].metadata.fullText,
    "SYNTHETIC FULL TEXT - permitted fixture",
  );
  assert.equal(record.productionEligible, false);
  assert.equal(record.reviewState, "quarantined");
});

test("T22 classifies licensed access but stores only bibliographic metadata without reuse permission", () => {
  const record = {
    provider: "Synthetic publisher",
    title: "Synthetic licensed fixture",
    accessStatus: "licensed",
    license: { name: "Synthetic publisher research license" },
    fullText: "SYNTHETIC LICENSE-RESTRICTED FULL TEXT",
    body: "SYNTHETIC LICENSE-RESTRICTED BODY",
  };
  const access = assessPublicationAccess(record);
  const normalized = normalizeEvidenceRecord(record);

  assert.equal(access.status, "licensed");
  assert.equal(access.fullTextStorageAllowed, false);
  assert.equal(normalized.title, record.title);
  assert.equal(normalized.originalMetadata[0].metadata.license.name, record.license.name);
  assert.equal("fullText" in normalized.originalMetadata[0].metadata, false);
  assert.equal("body" in normalized.originalMetadata[0].metadata, false);
});

test("T22 blocks paywalled text and preserves bibliographic metadata and provenance", () => {
  const normalized = normalizeEvidenceRecord({
    provider: "Synthetic paywall source",
    pmid: "99002201",
    title: "Synthetic paywalled fixture",
    sourceUrl: "https://example.test/record",
    providerRecordId: "synthetic:paywall:01",
    retrievedAt: "2026-12-22T00:00:00.000Z",
    paywalled: true,
    fullText: "SYNTHETIC PAYWALLED FULL TEXT",
    articleHtml: "SYNTHETIC PAYWALLED HTML",
    retrievedDocument: "SYNTHETIC PAYWALLED UNSTRUCTURED DOCUMENT",
  });

  assert.equal(normalized.accessAssessment.status, "restricted");
  assert.equal(normalized.accessAssessment.fullTextStorageAllowed, false);
  assert.equal(normalized.pmid, "99002201");
  assert.equal(normalized.title, "Synthetic paywalled fixture");
  assert.equal(normalized.originalMetadata[0].metadata.sourceUrl, "https://example.test/record");
  assert.equal(normalized.originalMetadata[0].metadata.providerRecordId, "synthetic:paywall:01");
  assert.equal(normalized.originalMetadata[0].metadata.retrievedAt, "2026-12-22T00:00:00.000Z");
  assert.equal("fullText" in normalized.originalMetadata[0].metadata, false);
  assert.equal("articleHtml" in normalized.originalMetadata[0].metadata, false);
  assert.equal("retrievedDocument" in normalized.originalMetadata[0].metadata, false);
});

test("T22 keeps unknown license status explicit and never stores unknown-license text", () => {
  const normalized = normalizeEvidenceRecord({
    provider: "Synthetic unknown-license source",
    title: "Synthetic unknown-license fixture",
    license: { status: "unknown_or_restricted", declaration: null },
    fullText: "SYNTHETIC UNKNOWN-LICENSE FULL TEXT",
  });

  assert.equal(normalized.accessAssessment.status, "unknown");
  assert.equal(normalized.accessAssessment.fullTextStorageAllowed, false);
  assert.equal(normalized.originalMetadata[0].metadata.license.status, "unknown_or_restricted");
  assert.equal("fullText" in normalized.originalMetadata[0].metadata, false);
});

test("T22 does not treat non-commercial or no-derivatives terms as storage permission", () => {
  for (const declaration of ["CC BY-NC 4.0", "CC BY-ND 4.0"]) {
    const assessment = assessPublicationAccess({
      license: {
        declaration,
        url: `https://creativecommons.org/licenses/${declaration.toLowerCase().replaceAll(" ", "-")}/4.0/`,
      },
    });
    assert.equal(assessment.fullTextStorageAllowed, false, declaration);
  }
});
