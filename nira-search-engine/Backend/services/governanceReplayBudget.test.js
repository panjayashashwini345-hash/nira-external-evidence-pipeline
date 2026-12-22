import assert from "node:assert/strict";
import express from "express";
import test, { after, before } from "node:test";
import searchRoutes from "../routes/searchRoutes.js";
import { assessClaimEligibility } from "./claimEligibilityService.js";
import {
  deduplicateEvidenceRecords,
  normalizeEvidenceRecord,
} from "./evidenceNormalizationService.js";
import { resolvePublicationIdentity } from "./publicationIdentityService.js";
import {
  loadProviderPolicy,
} from "./providerContractService.js";
import { searchGoogle } from "./searchService.js";
import { searchEvidenceWithFallback } from "./providerOrchestrationService.js";
import { validateAndRouteContext } from "./contextValidationService.js";

const TEST_API_KEY = "NIRA_SYNTHETIC_GOVERNANCE_TEST_KEY";
const SHARED_DOI = "10.9999/nira-replay-fixture";
const SHARED_PMID = "99002001";

let server;
let baseUrl;

before(async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/search", searchRoutes);
  server = await new Promise((resolve, reject) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
    listener.once("error", reject);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
});

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("T19 policy and assessment outputs enforce research-only quarantine", () => {
  const policy = loadProviderPolicy();
  assert.equal(policy.mode, "research_only");
  assert.equal(policy.production_write, false);
  assert.equal(policy.default_state, "quarantined");
  assert.deepEqual(new Set(policy.approval_required), new Set([
    "scientific_reviewer",
    "safety_review",
  ]));

  const sourceRecords = [
    {
      provider: "PubMed",
      doi: "10.9999/governance-fixture",
      title: "Synthetic governance fixture",
      abstract: "Synthetic abstract text.",
    },
    {
      provider: "Crossref",
      doi: "10.9999/governance-fixture",
      title: "Synthetic governance fixture",
      abstract: "Synthetic abstract text.",
    },
  ];
  const identity = resolvePublicationIdentity(sourceRecords);
  const eligibility = assessClaimEligibility(sourceRecords[0], {
    identityResult: identity,
  });
  const normalized = normalizeEvidenceRecord({
    provider: "Synthetic fixture",
    doi: "10.9999/quarantine-fixture",
    title: "Synthetic quarantine fixture",
    reviewState: "approved",
    productionEligible: true,
  });
  const context = validateAndRouteContext("C01");

  assert.equal(identity.reviewState, "quarantined");
  assert.equal(identity.productionEligible, false);
  assert.equal(eligibility.reviewState, "quarantined");
  assert.equal(eligibility.claimSupportAllowed, false);
  assert.equal(eligibility.productionEligible, false);
  assert.equal(normalized.reviewState, "quarantined");
  assert.equal(normalized.productionEligible, false);
  assert.equal(context.reviewState, "quarantined");
  assert.equal(context.productionEligible, false);
  assert.equal(context.productionWrite, false);
});

test("T19 exposes no production write or claim approval routes", async () => {
  for (const path of [
    "/api/search/production/write",
    "/api/search/evidence/approve",
    "/api/search/claim/approve",
  ]) {
    const response = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ synthetic: true }),
    });
    assert.equal(response.status, 404, `${path} must not be a production mutation route`);
  }
});

function replayRecords() {
  return {
    pubmedShared: {
      providerRecordId: "pubmed:99002001",
      pmid: SHARED_PMID,
      doi: `https://doi.org/${SHARED_DOI}`,
      title: "Synthetic replay article",
      publicationDate: "2024-03-01",
      sourceUrl: `https://pubmed.ncbi.nlm.nih.gov/${SHARED_PMID}/`,
      retrievedAt: "2026-12-22T01:00:00.000Z",
      keywords: ["synthetic", "replay"],
    },
    crossrefShared: {
      providerRecordId: `crossref:${SHARED_DOI}`,
      PMID: SHARED_PMID,
      DOI: SHARED_DOI,
      title: "Synthetic replay article",
      publicationDate: "2024-03-01",
      sourceUrl: `https://api.crossref.org/works/${SHARED_DOI}`,
      retrieved_at: "2026-12-22T01:01:00.000Z",
      keywords: ["replay", "fixture"],
    },
    pubmedOther: {
      providerRecordId: "pubmed:99002002",
      pmid: "99002002",
      doi: "10.9999/nira-replay-other-a",
      title: "Synthetic replay article A",
      publicationDate: "2023",
      retrievedAt: "2026-12-22T01:02:00.000Z",
    },
    crossrefOther: {
      providerRecordId: "crossref:10.9999/nira-replay-other-b",
      doi: "10.9999/nira-replay-other-b",
      title: "Synthetic replay article B",
      publicationDate: "2022",
      retrieved_at: "2026-12-22T01:03:00.000Z",
    },
  };
}

async function replaySearch(records, reverseResponses = false) {
  return searchEvidenceWithFallback("synthetic replay query", {
    providers: ["pubmed", "crossref"],
    limit: 10,
    retries: 0,
    providerSearchers: {
      pubmed: async () => ({
        totalFound: 2,
        records: reverseResponses
          ? [records.pubmedOther, records.pubmedShared]
          : [records.pubmedShared, records.pubmedOther],
      }),
      crossref: async () => ({
        totalFound: 2,
        records: reverseResponses
          ? [records.crossrefOther, records.crossrefShared]
          : [records.crossrefShared, records.crossrefOther],
      }),
    },
  });
}

test("T20 identical and reordered provider responses replay with stable deduplication and provenance", async () => {
  const inputs = replayRecords();
  const first = await replaySearch(inputs);
  const repeated = await replaySearch(inputs);
  const reordered = await replaySearch(inputs, true);

  assert.deepEqual(repeated.records, first.records);
  assert.deepEqual(reordered.records, first.records);
  assert.equal(first.records.length, 3);

  const shared = first.records.find((record) => record.doi === SHARED_DOI);
  assert.ok(shared);
  assert.equal(shared.recordId, `doi:${SHARED_DOI}`);
  assert.equal(shared.pmid, SHARED_PMID);
  assert.equal(shared.originalMetadata.length, 2);
  assert.deepEqual(
    new Set(shared.originalMetadata.map(({ metadata }) =>
      metadata.doi || metadata.DOI
    )),
    new Set([`https://doi.org/${SHARED_DOI}`, SHARED_DOI]),
  );
  assert.ok(shared.originalMetadata.every(({ metadata }) =>
    String(metadata.pmid || metadata.PMID) === SHARED_PMID
  ));
  assert.deepEqual(
    new Set(shared.originalMetadata.map(({ sourceProvider }) => sourceProvider)),
    new Set(["PubMed", "Crossref"]),
  );
  assert.deepEqual(
    new Set(shared.originalMetadata.map(({ metadata }) => metadata.providerRecordId)),
    new Set(["pubmed:99002001", `crossref:${SHARED_DOI}`]),
  );
  assert.deepEqual(
    new Set(shared.originalMetadata.map(({ metadata }) =>
      metadata.retrievedAt || metadata.retrieved_at
    )),
    new Set(["2026-12-22T01:00:00.000Z", "2026-12-22T01:01:00.000Z"]),
  );
  const identity = resolvePublicationIdentity(shared.originalMetadata.map((entry) => ({
    ...entry.metadata,
    doi: entry.metadata.doi || entry.metadata.DOI,
    pmid: entry.metadata.pmid || entry.metadata.PMID,
    provider: entry.sourceProvider,
  })));
  assert.equal(identity.independentEvidenceUnits, 1);
});

test("T20 exact repeated normalization preserves original identifiers, timestamps, and metadata", () => {
  const inputs = replayRecords();
  const first = deduplicateEvidenceRecords([
    { ...inputs.pubmedShared, sourceProvider: "PubMed" },
    { ...inputs.crossrefShared, sourceProvider: "Crossref" },
  ]);
  const repeated = deduplicateEvidenceRecords([
    { ...inputs.pubmedShared, sourceProvider: "PubMed" },
    { ...inputs.crossrefShared, sourceProvider: "Crossref" },
  ]);
  const reordered = deduplicateEvidenceRecords([
    { ...inputs.crossrefShared, sourceProvider: "Crossref" },
    { ...inputs.pubmedShared, sourceProvider: "PubMed" },
  ]);

  assert.deepEqual(repeated, first);
  assert.deepEqual(reordered, first);
  assert.equal(first.length, 1);
  assert.deepEqual(
    new Set(first[0].originalMetadata.map(({ metadata }) => metadata.providerRecordId)),
    new Set(["pubmed:99002001", `crossref:${SHARED_DOI}`]),
  );
});

test("T21 failed SerpApi attempts consume the run budget and block subsequent calls", async () => {
  const previousKey = process.env.SERPAPI_KEY;
  process.env.SERPAPI_KEY = TEST_API_KEY;
  const runContext = { calls: 11, maxCalls: 12 };
  let fetchCalls = 0;
  const fetchImpl = async () => {
    fetchCalls += 1;
    return new Response(null, { status: 503 });
  };

  try {
    await assert.rejects(() => searchGoogle("synthetic budget query", {
      runContext,
      retries: 0,
      fetchImpl,
    }), (error) => error.errorCategory === "server_error");
    assert.equal(runContext.calls, 12);
    assert.equal(fetchCalls, 1);

    await assert.rejects(() => searchGoogle("synthetic budget query", {
      runContext,
      retries: 0,
      fetchImpl,
    }), (error) => error.errorCategory === "call_limit");
    assert.equal(runContext.calls, 12);
    assert.equal(fetchCalls, 1);
  } finally {
    if (previousKey === undefined) {
      delete process.env.SERPAPI_KEY;
    } else {
      process.env.SERPAPI_KEY = previousKey;
    }
  }
});

test("T21 retry attempts each consume a call and stop exactly at the budget boundary", async () => {
  const previousKey = process.env.SERPAPI_KEY;
  process.env.SERPAPI_KEY = TEST_API_KEY;
  const runContext = { calls: 10, maxCalls: 12 };
  let fetchCalls = 0;

  try {
    await assert.rejects(() => searchGoogle("synthetic retry budget", {
      runContext,
      retries: 2,
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response(null, { status: 503 });
      },
    }), (error) => error.errorCategory === "call_limit" &&
      error.requestAttempts === 2);
    assert.equal(fetchCalls, 2);
    assert.equal(runContext.calls, 12);
  } finally {
    if (previousKey === undefined) {
      delete process.env.SERPAPI_KEY;
    } else {
      process.env.SERPAPI_KEY = previousKey;
    }
  }
});

test("T21 concurrent SerpApi requests cannot exceed the shared run budget", async () => {
  const previousKey = process.env.SERPAPI_KEY;
  process.env.SERPAPI_KEY = TEST_API_KEY;
  const runContext = { calls: 10, maxCalls: 12 };
  let fetchCalls = 0;
  let releaseResponses;
  const responseGate = new Promise((resolve) => {
    releaseResponses = resolve;
  });
  const fetchImpl = async () => {
    fetchCalls += 1;
    await responseGate;
    return jsonResponse({ organic_results: [] });
  };

  try {
    const pending = Array.from({ length: 5 }, () =>
      searchGoogle("synthetic concurrent budget", {
        runContext,
        retries: 0,
        fetchImpl,
      })
    );
    assert.equal(runContext.calls, 12);
    assert.equal(fetchCalls, 2);
    releaseResponses();
    const settled = await Promise.allSettled(pending);
    assert.equal(settled.filter(({ status }) => status === "fulfilled").length, 2);
    assert.equal(settled.filter(({ status, reason }) =>
      status === "rejected" && reason.errorCategory === "call_limit"
    ).length, 3);
    assert.equal(runContext.calls, 12);
    assert.equal(fetchCalls, 2);
  } finally {
    if (previousKey === undefined) {
      delete process.env.SERPAPI_KEY;
    } else {
      process.env.SERPAPI_KEY = previousKey;
    }
  }
});
