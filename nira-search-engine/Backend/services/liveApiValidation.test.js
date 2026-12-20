import assert from "node:assert/strict";
import express from "express";
import test, { after, before } from "node:test";
import {
  fetchCrossrefDetails,
  searchCrossref,
} from "../providers/crossrefProvider.js";
import {
  fetchEuropePmcDetails,
  searchEuropePmc,
} from "../providers/europePmcProvider.js";
import { searchIndianDermatology } from "../providers/indianDermatologyProvider.js";
import {
  fetchPubMedDetails,
  searchPubMed,
} from "../providers/pubmedProvider.js";
import { searchWeb } from "./searchService.js";
import { detectDuplicatePublications } from "./duplicateDetectionService.js";
import { assessEvidence } from "./evidenceAssessmentService.js";
import { normalizeEvidenceRecords } from "./evidenceNormalizationService.js";
import { checkPublicationIntegrity } from "./publicationIntegrityService.js";
import { normalizeVerificationDoi, verifyPublication } from "./publicationVerificationService.js";
import { searchEvidenceWithFallback } from "./providerOrchestrationService.js";
import { searchUnifiedEvidence } from "./unifiedEvidenceService.js";
import searchRoutes from "../routes/searchRoutes.js";

const QUERY = "atopic dermatitis skin barrier";
const KNOWN_PMID = "32450107";
const REQUEST_TIMEOUT_MS = 60000;
const nativeFetch = globalThis.fetch;
const responseCache = new Map();
const liveReports = [];
let localServer;
let localBaseUrl;
let failSerpApiOnce = false;

globalThis.fetch = async (input, init = {}) => {
  const requestUrl = typeof input === "string" ? input : input.url;
  const url = new URL(requestUrl);
  if (url.hostname === "127.0.0.1" || url.hostname === "localhost") {
    return nativeFetch(input, init);
  }

  if (failSerpApiOnce && url.hostname === "serpapi.com") {
    failSerpApiOnce = false;
    return new Response(null, { status: 503 });
  }

  const method = init.method || (typeof input === "object" ? input.method : "GET");
  const cacheKey = `${method}:${url.href}`;
  if (method === "GET" && responseCache.has(cacheKey)) {
    return responseCache.get(cacheKey).clone();
  }

  const response = await nativeFetch(input, init);
  if (method === "GET" && response.ok) {
    responseCache.set(cacheKey, response.clone());
  }
  return response;
};

before(async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/search", searchRoutes);
  app.use((error, _req, res, next) => {
    if (error?.type === "entity.parse.failed") {
      return res.status(400).json({
        success: false,
        message: "Malformed JSON request body.",
      });
    }
    return next(error);
  });
  localServer = await new Promise((resolve, reject) => {
    const server = app.listen(0, "127.0.0.1", () => resolve(server));
    server.once("error", reject);
  });
  const address = localServer.address();
  localBaseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  if (localServer) {
    await new Promise((resolve) => localServer.close(resolve));
  }
  globalThis.fetch = nativeFetch;

  const counts = Object.fromEntries(["passed", "failed", "skipped"].map((status) => [
    status,
    liveReports.filter((entry) => entry.status === status).length,
  ]));
  console.log(
    `LIVE VALIDATION SUMMARY: passed=${counts.passed}, failed=${counts.failed}, skipped=${counts.skipped}`,
  );
  for (const entry of liveReports) {
    console.log(`LIVE ${entry.status.toUpperCase()}: ${entry.check}${entry.detail ? ` (${entry.detail})` : ""}`);
  }
});

test("live provider: SerpApi Google search", { timeout: REQUEST_TIMEOUT_MS }, async (t) => {
  if (!process.env.SERPAPI_KEY) {
    report("skipped", "SerpApi Google search", "SERPAPI_KEY is not set in the test environment");
    t.skip("SKIPPED: set SERPAPI_KEY in the environment to run the SerpApi live check.");
    return;
  }

  await runLiveCheck(t, "SerpApi Google search", async () => {
    const results = await searchWeb(QUERY);
    assert.ok(Array.isArray(results));
    assert.ok(results.every((result) =>
      typeof result.title === "string" && typeof result.link === "string"
    ));
    report("passed", "SerpApi Google search", `${results.length} results`);
  });
});

test("live provider: PubMed search and known PMID details", { timeout: REQUEST_TIMEOUT_MS }, async (t) => {
  const search = await runLiveCheck(t, "PubMed search", async () => {
    const search = await searchPubMed(QUERY, 1);
    assert.ok(Number.isFinite(search.totalFound));
    assert.ok(Array.isArray(search.publicationIds));
    assert.ok(search.publicationIds.length <= 1);
    return search;
  }, (search) => {
    report("passed", "PubMed search", `${search.returned} result(s), total ${search.totalFound}`);
  });
  if (!search) {
    return;
  }

  await runLiveCheck(t, "PubMed EFetch for known PMID", async () => {
    const details = await fetchPubMedDetails([KNOWN_PMID]);
    assert.ok(Array.isArray(details.articles));
    assert.ok(details.articles.some((article) => article.pmid === KNOWN_PMID));
    livePubMedDetails = details;
    report("passed", "PubMed EFetch for known PMID", `PMID ${KNOWN_PMID}`);
    return details;
  });
});

test("live integrity check: correction notice found through PubMed", { timeout: 120000 }, async (t) => {
  const search = await runLiveCheck(t, "PubMed correction-notice search", async () => {
    const result = await searchPubMed('"Published Erratum"[Publication Type] AND dermatology', 1);
    assert.ok(Array.isArray(result.publicationIds));
    return result;
  }, (result) => {
    report("passed", "PubMed correction-notice search", `${result.returned} result(s)`);
  });
  if (!search) {
    return;
  }
  if (!search.publicationIds.length) {
    report("skipped", "Live correction-notice integrity check", "PubMed returned no matching notice records");
    t.skip("SKIPPED: no correction notice was returned by the live PubMed search.");
    return;
  }

  const details = await runLiveCheck(t, "PubMed correction-notice details", async () => {
    const result = await fetchPubMedDetails([search.publicationIds[0]]);
    assert.ok(result.articles.length);
    return result;
  });
  if (!details) {
    return;
  }

  const notice = details.articles[0];
  const integrity = await runLiveCheck(t, "Live correction-notice integrity classification", async () => {
    const result = await checkPublicationIntegrity({ pmid: notice.pmid });
    assert.ok(result.integrityNotices.some((finding) =>
      finding.classification === "correction_notice"
    ));
    return result;
  }, (result) => {
    report(
      "passed",
      "Live correction-notice integrity classification",
      `notice PMID ${notice.pmid}; status=${result.integrityStatus}`,
    );
  });
  if (!integrity) {
    return;
  }
});

test("live provider: Europe PMC search and known PMID details", { timeout: REQUEST_TIMEOUT_MS }, async (t) => {
  const search = await runLiveCheck(t, "Europe PMC search", async () => {
    const result = await searchEuropePmc(QUERY, 1);
    assert.ok(Number.isFinite(result.totalFound));
    assert.ok(Array.isArray(result.articles));
    assert.ok(result.articles.length <= 1);
    return result;
  }, (result) => {
    liveEuropePmcSearch = result;
    report("passed", "Europe PMC search", `${result.returned} result(s), total ${result.totalFound}`);
  });
  if (!search) {
    return;
  }

  await runLiveCheck(t, "Europe PMC core details for known PMID", async () => {
    const result = await fetchEuropePmcDetails([{ type: "pmid", value: KNOWN_PMID }]);
    assert.ok(Array.isArray(result.articles));
    assert.ok(result.articles.some((article) => article.pmid === KNOWN_PMID));
    liveEuropePmcDetails = result;
    report("passed", "Europe PMC core details for known PMID", `PMID ${KNOWN_PMID}`);
    return result;
  });
});

test("live provider: Crossref search and DOI details", { timeout: REQUEST_TIMEOUT_MS }, async (t) => {
  const search = await runLiveCheck(t, "Crossref Works search", async () => {
    const result = await searchCrossref(QUERY, 1);
    assert.ok(Number.isFinite(result.totalFound));
    assert.ok(Array.isArray(result.articles));
    assert.ok(result.articles.length <= 1);
    return result;
  }, (result) => {
    liveCrossrefSearch = result;
    report("passed", "Crossref Works search", `${result.returned} result(s), total ${result.totalFound}`);
  });
  if (!search) {
    return;
  }

  const doi = getLiveDoi();
  if (!doi) {
    report("skipped", "Crossref DOI details", "No DOI was returned by the live search/detail responses");
    t.skip("SKIPPED: no DOI was supplied by a successful live provider response.");
    return;
  }

  await runLiveCheck(t, "Crossref details for live DOI", async () => {
    const result = await fetchCrossrefDetails([doi]);
    assert.ok(Array.isArray(result.articles));
    assert.ok(result.articles.some((article) =>
      normalizeVerificationDoi(article.doi) === normalizeVerificationDoi(doi)
    ));
    liveCrossrefDetails = result;
    report("passed", "Crossref details for live DOI", "DOI came from a live provider response");
    return result;
  });
});

test("live provider: Indian dermatology discovery", { timeout: REQUEST_TIMEOUT_MS }, async (t) => {
  await runLiveCheck(t, "Indian dermatology source discovery", async () => {
    const result = await searchIndianDermatology(QUERY, 1);
    assert.equal(result.provider, "NIRA Indian Dermatology Source Discovery");
    assert.ok(Array.isArray(result.articles));
    assert.ok(Array.isArray(result.sourceErrors));
    assert.ok(result.articles.length <= 1);
    liveIndianSearch = result;
    const failedSources = result.sourceErrors.map(({ source }) => source).join(", ");
    report(
      "passed",
      "Indian dermatology source discovery",
      failedSources ? `partial sources; unavailable: ${failedSources}` : `${result.returned} result(s)`,
    );
    return result;
  });
});

test("live unified search, normalization, verification, duplicates, integrity, and assessment", { timeout: 120000 }, async (t) => {
  const unified = await runLiveCheck(t, "Unified evidence search", async () => {
    const result = await searchUnifiedEvidence(QUERY, 1, [
      "pubmed",
      "europepmc",
      "crossref",
    ]);
    assert.ok(Array.isArray(result.records));
    assert.ok(Array.isArray(result.sourceErrors));
    report(
      "passed",
      "Unified evidence search",
      `${result.returned} normalized record(s); ${result.sourceErrors.length} provider warning(s)`,
    );
    return result;
  });
  if (!unified) {
    return;
  }
  if (!unified.records.length) {
    report("skipped", "Live publication pipeline", "No unified records were available");
    t.skip("SKIPPED: no live publication records were available for downstream checks.");
    return;
  }

  const normalized = normalizeEvidenceRecords(unified.records);
  assert.ok(normalized.length > 0);
  report("passed", "Evidence normalization", `${normalized.length} record(s) normalized`);

  const identifiers = getLiveIdentifiers();
  if (!identifiers.doi && !identifiers.pmid && !identifiers.pmcid) {
    report("skipped", "Publication verification and integrity", "No live provider identifier was available");
    t.skip("SKIPPED: live providers returned no DOI, PMID, or PMCID.");
    return;
  }

  const verification = await runLiveCheck(t, "Cross-provider publication verification", async () => {
    const result = await verifyPublication(identifiers);
    assert.ok(["verified", "partial_match", "metadata_conflict", "unverified"].includes(result.status));
    assert.equal(result.providers.length, 3);
    return result;
  }, (result) => {
    report("passed", "Cross-provider publication verification", `status=${result.status}`);
  });
  if (!verification) {
    return;
  }

  const duplicateResult = detectDuplicatePublications(normalized);
  assert.ok(Array.isArray(duplicateResult.duplicateGroups));
  assert.equal(duplicateResult.normalizedRecordCount, normalized.length);
  report("passed", "Live-data duplicate detection", `${duplicateResult.duplicateGroups.length} duplicate group(s)`);

  const integrity = await runLiveCheck(t, "Live publication integrity lookup", async () => {
    const result = await checkPublicationIntegrity(identifiers);
    assert.ok(Array.isArray(result.integrityNotices));
    assert.ok([
      "retracted_publication",
      "retraction_notice",
      "corrected_publication",
      "correction_notice",
      "expression_of_concern",
      "updated_or_republished_article",
      "no_known_integrity_notice_found",
      "unable_to_verify",
    ].includes(result.integrityStatus));
    return result;
  }, (result) => {
    report("passed", "Live publication integrity lookup", `status=${result.integrityStatus}; coverage=${result.coverageStatus}`);
  });
  if (!integrity) {
    return;
  }

  const assessment = assessEvidence(normalized, {
    duplicateResults: duplicateResult,
    integrityResults: integrity,
    providerFailures: unified.sourceErrors,
  });
  assert.equal(assessment.recordCount, normalized.length);
  assert.ok(assessment.records.every((record) =>
    ["strong_metadata", "moderate_metadata", "limited_metadata", "insufficient_information"]
      .includes(record.assessmentCategory)
  ));
  assert.equal(assessment.scientificStudyQuality.status, "not_assessed");
  report("passed", "Live evidence metadata assessment", `${assessment.recordCount} record(s); scientific quality not assessed`);
});

test("live Express routes: successful search and evidence endpoints", { timeout: 120000 }, async (t) => {
  const search = await runLiveRouteCheck(t, "GET /api/search/europepmc", "/api/search/europepmc?q=atopic%20dermatitis%20skin%20barrier&limit=1", (body) => {
    assert.equal(body.success, true);
    assert.ok(Array.isArray(body.articles));
  });
  if (!search) {
    return;
  }

  const evidence = await runLiveRouteCheck(t, "GET /api/search/evidence", "/api/search/evidence?q=atopic%20dermatitis%20skin%20barrier&limit=1&providers=europepmc", (body) => {
    assert.equal(body.success, true);
    assert.ok(Array.isArray(body.records));
  });
  if (!evidence) {
    return;
  }

  if (liveEuropePmcDetails?.articles.length) {
    const details = await runLiveRouteCheck(
      t,
      "GET /api/search/europepmc/details",
      `/api/search/europepmc/details?pmid=${KNOWN_PMID}`,
      (body) => {
        assert.equal(body.success, true);
        assert.ok(body.articles.some((article) => article.pmid === KNOWN_PMID));
      },
    );
    if (!details) {
      return;
    }
  } else {
    report("skipped", "GET /api/search/europepmc/details", "Known PMID detail response was unavailable");
    t.diagnostic("SKIPPED: Europe PMC details route has no successful known-PMID prerequisite.");
  }

  if (livePubMedDetails?.articles.length) {
    const pubmedDetails = await runLiveRouteCheck(
      t,
      "GET /api/search/pubmed/details",
      `/api/search/pubmed/details?ids=${KNOWN_PMID}`,
      (body) => {
        assert.equal(body.success, true);
        assert.ok(body.articles.some((article) => article.pmid === KNOWN_PMID));
      },
    );
    if (!pubmedDetails) {
      return;
    }
  } else {
    report("skipped", "GET /api/search/pubmed/details", "Known PMID detail response was unavailable");
    t.diagnostic("SKIPPED: PubMed details route has no successful known-PMID prerequisite.");
  }

  const doi = getLiveDoi();
  if (doi) {
    const crossrefDetails = await runLiveRouteCheck(
      t,
      "GET /api/search/crossref/details",
      `/api/search/crossref/details?${new URLSearchParams({ doi })}`,
      (body) => {
        assert.equal(body.success, true);
        assert.ok(Array.isArray(body.articles));
      },
    );
    if (!crossrefDetails) {
      return;
    }
  } else {
    report("skipped", "GET /api/search/crossref/details", "No live DOI was available");
    t.diagnostic("SKIPPED: Crossref details route requires a DOI returned by a live provider.");
  }

  const indian = await runLiveRouteCheck(
    t,
    "GET /api/search/indian-dermatology",
    "/api/search/indian-dermatology?q=atopic%20dermatitis%20skin%20barrier&limit=1",
    (body) => {
      assert.equal(body.success, true);
      assert.ok(Array.isArray(body.articles));
    },
  );
  if (!indian) {
    return;
  }
});

test("live Express routes: verification, integrity, duplicate, and assessment endpoints", { timeout: 120000 }, async (t) => {
  const identifiers = getLiveIdentifiers();
  const search = new URLSearchParams(identifiers).toString();
  if (!search) {
    report("skipped", "Publication routes", "No live identifier was available");
    t.skip("SKIPPED: no live publication identifier was available for routes.");
    return;
  }

  const verification = await runLiveRouteCheck(
    t,
    "GET /api/search/publication/verify",
    `/api/search/publication/verify?${search}`,
    (body) => {
      assert.equal(body.success, true);
      assert.ok(body.status);
    },
  );
  if (!verification) {
    return;
  }
  const integrity = await runLiveRouteCheck(
    t,
    "GET /api/search/publication/integrity",
    `/api/search/publication/integrity?${search}`,
    (body) => {
      assert.equal(body.success, true);
      assert.ok(body.integrityStatus);
    },
  );
  if (!integrity) {
    return;
  }

  const liveRecords = getLiveProviderRecords();
  if (!liveRecords.length) {
    report("skipped", "POST evidence routes", "No live publication records were available");
    t.diagnostic("SKIPPED: duplicate and assessment POST routes require a live provider record.");
    return;
  }
  const duplicates = await runLiveRouteCheck(
    t,
    "POST /api/search/evidence/duplicates",
    "/api/search/evidence/duplicates",
    (body) => {
      assert.equal(body.success, true);
      assert.ok(Array.isArray(body.duplicateGroups));
    },
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(liveRecords) },
  );
  if (!duplicates) {
    return;
  }
  const assessment = await runLiveRouteCheck(
    t,
    "POST /api/search/evidence/assessment",
    "/api/search/evidence/assessment",
    (body) => {
      assert.equal(body.success, true);
      assert.ok(Array.isArray(body.records));
    },
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(liveRecords) },
  );
  if (!assessment) {
    return;
  }
});

test("live Express routes: validation, empty search, and partial provider fallback", { timeout: 120000 }, async (t) => {
  await expectRouteStatus(t, "missing search query", "/api/search/europepmc", 400);
  await expectRouteStatus(t, "invalid PMID", "/api/search/pubmed/details?ids=not-a-pmid", 400);
  await expectRouteStatus(t, "invalid DOI", "/api/search/crossref/details?doi=not-a-doi", 400);
  await expectRouteStatus(t, "invalid search limit", "/api/search/crossref?q=skin%20barrier&limit=101", 400);
  await expectRouteStatus(
    t,
    "malformed resilient-search timeout parameter",
    "/api/search/evidence/resilient?q=skin%20barrier&providers=pubmed&timeoutMs=invalid",
    400,
  );
  await expectRouteStatus(t, "malformed JSON request body", "/api/search/evidence/assessment", 400, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{",
  });

  const emptyResults = await runLiveRouteCheck(
    t,
    "empty PubMed search response",
    "/api/search/pubmed?q=%22nira%20live%20validation%20sentinel%20no%20record%20zqvx%2020261221%22%5BTitle%5D",
    (body) => {
      assert.equal(body.success, true);
      assert.equal(body.totalFound, 0);
      assert.deepEqual(body.publicationIds, []);
    },
  );
  if (!emptyResults) {
    return;
  }

  failSerpApiOnce = Boolean(process.env.SERPAPI_KEY);
  const fallback = await runLiveRouteCheck(
    t,
    "partial provider fallback with a live PubMed response",
    "/api/search/evidence/resilient?q=atopic%20dermatitis%20skin%20barrier&limit=1&providers=serpapi,pubmed&timeoutMs=35000&retries=0",
    (body) => {
      assert.equal(body.overallStatus, "partial_success");
      assert.ok(body.records.length > 0);
      assert.equal(body.providers.find(({ provider }) => provider === "pubmed").status, "success");
      assert.equal(body.providers.find(({ provider }) => provider === "serpapi").status, "failed");
    },
  );
  if (!fallback) {
    return;
  }
});

let livePubMedDetails;
let liveEuropePmcSearch;
let liveEuropePmcDetails;
let liveCrossrefSearch;
let liveCrossrefDetails;
let liveIndianSearch;
async function runLiveCheck(t, check, operation, validateResult = () => {}) {
  try {
    const result = await operation();
    validateResult(result);
    return result;
  } catch (error) {
    const category = classifyLiveError(error);
    const message = safeErrorMessage(error);
    if (category === "provider_unavailable" || category === "rate_limited") {
      report("skipped", check, `${category}: ${message}`);
      t.skip(`SKIPPED (${category}): ${message}`);
      return null;
    }

    report("failed", check, `${category}: ${message}`);
    throw new Error(`LIVE_CHECK_FAILED [${category}] ${check}: ${message}`);
  }
}

async function runLiveRouteCheck(t, check, path, validateBody, init = {}) {
  return runLiveCheck(t, check, async () => {
    const response = await nativeFetch(`${localBaseUrl}${path}`, {
      ...init,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok) {
      const message = body?.error || body?.message || `HTTP ${response.status}`;
      const error = new Error(message);
      error.statusCode = response.status;
      throw error;
    }
    return body;
  }, (body) => {
    validateBody(body);
    report("passed", check);
  });
}

async function expectRouteStatus(t, check, path, expectedStatus, init = {}) {
  try {
    const response = await nativeFetch(`${localBaseUrl}${path}`, {
      ...init,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    assert.equal(response.status, expectedStatus);
    report("passed", `Express ${check}`, `HTTP ${expectedStatus}`);
  } catch (error) {
    const category = classifyLiveError(error);
    report("failed", `Express ${check}`, `${category}: ${safeErrorMessage(error)}`);
    throw error;
  }
}

function getLiveDoi() {
  return liveCrossrefSearch?.articles.find((article) =>
    typeof article.doi === "string" && article.doi.trim()
  )?.doi || liveEuropePmcDetails?.articles.find((article) =>
    typeof article.doi === "string" && article.doi.trim()
  )?.doi || livePubMedDetails?.articles.find((article) =>
    typeof article.doi === "string" && article.doi.trim()
  )?.doi || null;
}

function getLiveIdentifiers() {
  const europeRecord = liveEuropePmcDetails?.articles.find((article) =>
    article.pmid === KNOWN_PMID
  );
  const pubmedRecord = livePubMedDetails?.articles.find((article) =>
    article.pmid === KNOWN_PMID
  );
  const identifiers = {};
  const doi = europeRecord?.doi || pubmedRecord?.doi;
  if (doi) {
    identifiers.doi = doi;
  }
  if (europeRecord || pubmedRecord) {
    identifiers.pmid = KNOWN_PMID;
  }
  if (!identifiers.doi && !identifiers.pmid) {
    const fallbackDoi = getLiveDoi();
    if (fallbackDoi) {
      identifiers.doi = fallbackDoi;
    }
  }
  return identifiers;
}

function getLiveProviderRecords() {
  return [
    ...(livePubMedDetails?.articles || []),
    ...(liveEuropePmcSearch?.articles || []),
    ...(liveEuropePmcDetails?.articles || []),
    ...(liveCrossrefSearch?.articles || []),
    ...(liveCrossrefDetails?.articles || []),
    ...(liveIndianSearch?.articles || []),
  ];
}

function classifyLiveError(error) {
  const message = String(error?.message || "");
  const statusMatch = message.match(/\b(?:http|status(?: code)?)\s*[:=]?\s*(\d{3})\b/i);
  const status = Number(statusMatch?.[1] || error?.statusCode || 0);
  if (status === 429 || /\brate.?limit(?:ed)?\b/i.test(message)) {
    return "rate_limited";
  }
  if (
    status >= 500 ||
    error?.name === "AbortError" ||
    /\b(?:timed? out|timeout|unable to connect|network|fetch failed|econn|enotfound)\b/i.test(message)
  ) {
    return "provider_unavailable";
  }
  return "assertion_or_request_failure";
}

function safeErrorMessage(error) {
  const message = typeof error?.message === "string" ? error.message : "Live request failed.";
  return message
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [redacted]")
    .replace(/((?:api[_-]?key|access[_-]?token|authorization|password|client[_-]?secret)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s&,;]+)/gi, "$1[redacted]")
    .replace(/([?&](?:api[_-]?key|access[_-]?token|token)=)[^&\s]+/gi, "$1[redacted]")
    .slice(0, 300);
}

function report(status, check, detail = "") {
  liveReports.push({ status, check, detail });
}
