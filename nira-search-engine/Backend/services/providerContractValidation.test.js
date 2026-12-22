import assert from "node:assert/strict";
import express from "express";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  fetchEuropePmcDetails,
  fetchEuropePmcFullText,
} from "../providers/europePmcProvider.js";
import { resolveCrossrefDoi } from "../providers/crossrefProvider.js";
import { searchIndianDermatologyCase } from "../providers/indianDermatologyProvider.js";
import { fetchPubMedDetails, searchPubMed } from "../providers/pubmedProvider.js";
import searchRoutes from "../routes/searchRoutes.js";
import {
  loadProviderContracts,
  loadProviderPolicy,
  requestProviderText,
} from "./providerContractService.js";
import { searchEvidenceWithFallback } from "./providerOrchestrationService.js";
import {
  searchGoogle,
  searchGoogleScholar,
} from "./searchService.js";

const originalApiKey = process.env.SERPAPI_KEY;
const FIXTURE_KEY = "NIRA_TEST_FIXTURE_ONLY";
const KIT_ROOT = new URL(
  "../../../NIRA_External_Evidence_Validation_Kit/NIRA_External_Evidence_Validation_Kit/",
  import.meta.url,
);

test("official policy and provider contracts expose bounded research-only request parameters", () => {
  const policy = loadProviderPolicy();
  const providers = loadProviderContracts();
  assert.equal(policy.mode, "research_only");
  assert.equal(policy.production_write, false);
  assert.equal(policy.default_state, "quarantined");
  assert.deepEqual(new Set(policy.approval_required), new Set([
    "scientific_reviewer",
    "safety_review",
  ]));
  assert.equal(policy.allow_snippets_as_evidence, false);
  assert.equal(policy.allow_unlicensed_fulltext_storage, false);
  assert.equal(policy.timeout_seconds, 15);
  assert.equal(policy.max_response_bytes, 2_000_000);
  assert.equal(policy.retries_max, 2);
  assert.equal(policy.max_serp_calls_per_run, 12);
  assert.equal(providers.find(({ provider }) => provider === "serp_google").params.engine, "google");
  assert.equal(providers.find(({ provider }) => provider === "serp_scholar").params.engine, "google_scholar");
  assert.equal(providers.find(({ provider }) => provider === "pubmed_search").params.retmax, 5);
  assert.equal(providers.find(({ provider }) => provider === "europe_pmc").params.resultType, "core");
});

test("SerpApi adapters use Google and Google Scholar contracts and omit snippets from evidence fields", async () => {
  process.env.SERPAPI_KEY = FIXTURE_KEY;
  const seen = [];
  const fetchImpl = async (input) => {
    const url = new URL(input);
    seen.push(url);
    return jsonResponse({
      organic_results: [{
        title: "Synthetic indexed publication",
        link: "https://example.invalid/article",
        snippet: "Synthetic snippet is discovery text only.",
      }],
    });
  };

  try {
    const google = await searchGoogle("synthetic skin barrier", { fetchImpl, retries: 0 });
    const scholar = await searchGoogleScholar("synthetic skin barrier", { fetchImpl, retries: 0 });
    assert.equal(seen[0].searchParams.get("engine"), "google");
    assert.equal(seen[0].searchParams.get("gl"), "in");
    assert.equal(seen[1].searchParams.get("engine"), "google_scholar");
    assert.equal(seen[0].searchParams.get("api_key"), FIXTURE_KEY);
    assert.equal(google[0].snippet, "Synthetic snippet is discovery text only.");
    assert.deepEqual(Object.keys(scholar[0]).sort(), ["link", "snippet", "title"]);
    assert.equal("abstract" in scholar[0], false);
  } finally {
    restoreApiKey();
  }
});

test("Google Scholar Express route is independently registered and discovery-only", async () => {
  const previousFetch = globalThis.fetch;
  const previousApiKey = process.env.SERPAPI_KEY;
  process.env.SERPAPI_KEY = FIXTURE_KEY;
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.hostname === "serpapi.com") {
      assert.equal(url.searchParams.get("engine"), "google_scholar");
      return jsonResponse({
        organic_results: [{
          title: "Synthetic Scholar listing",
          link: "https://fixture.invalid/scholar",
          snippet: "Synthetic discovery snippet.",
        }],
      });
    }
    return previousFetch(input, init);
  };
  const app = express();
  app.use("/api/search", searchRoutes);
  const server = await new Promise((resolve, reject) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
    instance.once("error", reject);
  });
  try {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/api/search/google-scholar?q=synthetic`,
    );
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.evidenceEligible, false);
    assert.equal(body.results[0].snippet, "Synthetic discovery snippet.");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    globalThis.fetch = previousFetch;
    if (previousApiKey === undefined) {
      delete process.env.SERPAPI_KEY;
    } else {
      process.env.SERPAPI_KEY = previousApiKey;
    }
  }
});

test("unified SerpApi results are explicitly discovery-only and exclude snippets from evidence metadata", async () => {
  const previousFetch = globalThis.fetch;
  process.env.SERPAPI_KEY = FIXTURE_KEY;
  globalThis.fetch = async (input) => {
    const url = new URL(input);
    return jsonResponse({
      organic_results: [{
        title: `Synthetic ${url.searchParams.get("engine")} listing`,
        link: `https://fixture.invalid/${url.searchParams.get("engine")}`,
        snippet: "Synthetic snippet must not enter the evidence record.",
      }],
    });
  };
  try {
    const result = await searchEvidenceWithFallback("synthetic research query", {
      providers: ["serpapi"],
      engines: ["google", "google_scholar"],
      retries: 0,
    });
    assert.equal(result.records.length, 2);
    for (const record of result.records) {
      const sourceMetadata = record.originalMetadata[0].metadata;
      assert.equal(sourceMetadata.recordKind, "discovery_only");
      assert.equal(sourceMetadata.evidenceEligible, false);
      assert.equal("snippet" in sourceMetadata, false);
      assert.equal(
        sourceMetadata.discoverySnippet,
        "Synthetic snippet must not enter the evidence record.",
      );
      assert.notEqual(record.abstract, "Synthetic snippet must not enter the evidence record.");
    }
  } finally {
    globalThis.fetch = previousFetch;
    restoreApiKey();
  }
});

test("SerpApi handles missing credentials, API errors, malformed JSON, and malformed organic results", async () => {
  delete process.env.SERPAPI_KEY;
  await assert.rejects(() => searchGoogle("test", {
    fetchImpl: async () => { throw new Error("should not be called"); },
  }), /SERPAPI_KEY is missing/);

  process.env.SERPAPI_KEY = FIXTURE_KEY;
  try {
    await assert.rejects(() => searchGoogle("test", {
      retries: 0,
      fetchImpl: async () => jsonResponse({ error: "fixture error" }),
    }), /SerpApi returned an API error/);
    await assert.rejects(() => searchGoogle("test", {
      retries: 0,
      fetchImpl: async () => new Response("{"),
    }), /Invalid JSON response/);
    await assert.rejects(() => searchGoogle("test", {
      retries: 0,
      fetchImpl: async () => jsonResponse({ organic_results: {} }),
    }), /Malformed organic_results/);
    await assert.rejects(() => searchGoogle("test", {
      retries: 0,
      fetchImpl: async () => new Response(null, { status: 429 }),
    }), (error) => error.errorCategory === "rate_limited");
  } finally {
    restoreApiKey();
  }
});

test("SerpApi applies the official retry ceiling and response byte limit", async () => {
  let attempts = 0;
  const result = await requestProviderText("https://api.crossref.org/works/10.0000%2Fretry", {
    retries: 2,
    fetchImpl: async () => {
      attempts += 1;
      return attempts < 3
        ? new Response(null, { status: 503, headers: { "retry-after": "0.01" } })
        : new Response("ok");
    },
  });
  assert.equal(result, "ok");
  assert.equal(attempts, 3);

  await assert.rejects(() => requestProviderText("https://api.crossref.org/works/10.0000%2Flarge", {
    retries: 0,
    maxResponseBytes: 2,
    fetchImpl: async () => new Response("larger than limit"),
  }), (error) => error.errorCategory === "response_too_large");
});

test("SerpApi enforces the twelve-request run budget including direct adapter calls", async () => {
  const previousApiKey = process.env.SERPAPI_KEY;
  process.env.SERPAPI_KEY = FIXTURE_KEY;
  let calls = 0;
  const runContext = { calls: 0, maxCalls: 100 };
  const fetchImpl = async () => {
    calls += 1;
    return jsonResponse({ organic_results: [] });
  };
  try {
    for (let index = 0; index < 12; index += 1) {
      await searchGoogle("synthetic query", { fetchImpl, retries: 0, runContext });
    }
    await assert.rejects(() => searchGoogle("synthetic query", {
      fetchImpl,
      retries: 0,
      runContext,
    }), (error) => error.errorCategory === "call_limit");
    assert.equal(calls, 12);
    assert.equal(runContext.calls, 12);
  } finally {
    if (previousApiKey === undefined) {
      delete process.env.SERPAPI_KEY;
    } else {
      process.env.SERPAPI_KEY = previousApiKey;
    }
  }
});

test("PubMed ESearch and EFetch resolve IDs to structured publication metadata", async () => {
  const seen = [];
  const fetchImpl = async (input) => {
    const url = new URL(input);
    seen.push(url);
    if (url.pathname.endsWith("/esearch.fcgi")) {
      return jsonResponse({ esearchresult: { count: "1", idlist: ["90000001"] } });
    }
    return new Response(pubmedXml("90000001", "Synthetic PubMed fixture title"));
  };

  const search = await searchPubMed("synthetic barrier", 20, { fetchImpl, retries: 0 });
  const details = await fetchPubMedDetails(search.publicationIds, { fetchImpl, retries: 0 });
  assert.equal(seen[0].searchParams.get("db"), "pubmed");
  assert.equal(seen[0].searchParams.get("retmode"), "json");
  assert.equal(seen[0].searchParams.get("retmax"), "5");
  assert.equal(seen[1].searchParams.get("retmode"), "xml");
  assert.equal(seen[1].searchParams.get("id"), "90000001");
  assert.equal(details.articles[0].pmid, "90000001");
  assert.equal(details.articles[0].title, "Synthetic PubMed fixture title");
  assert.deepEqual(details.missingIds, []);
});

test("PubMed rejects missing identifiers and malformed XML without making invalid fetches", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return new Response("<PubmedArticleSet><broken></PubmedArticleSet>");
  };
  await assert.rejects(() => fetchPubMedDetails([], { fetchImpl }), /At least one PubMed/);
  await assert.rejects(() => fetchPubMedDetails(["not-a-pmid"], { fetchImpl }), /valid positive numeric/);
  assert.equal(calls, 0);
  await assert.rejects(() => fetchPubMedDetails(["90000001"], {
    fetchImpl,
    retries: 0,
  }), /Invalid XML response/);
});

test("Europe PMC resolves PMID through the MED core contract", async () => {
  let requested;
  const fetchImpl = async (input) => {
    requested = new URL(input);
    return jsonResponse({
      hitCount: 1,
      resultList: {
        result: [{
          pmid: "90000002",
          title: "Synthetic Europe PMC fixture title",
          doi: "10.0000/europe-fixture",
          pubYear: "2025",
        }],
      },
    });
  };
  const result = await fetchEuropePmcDetails(
    [{ type: "pmid", value: "90000002" }],
    { fetchImpl, retries: 0 },
  );
  assert.equal(requested.searchParams.get("query"), "EXT_ID:90000002 AND SRC:MED");
  assert.equal(requested.searchParams.get("resultType"), "core");
  assert.equal(result.articles[0].pmid, "90000002");
  assert.equal(result.articles[0].title, "Synthetic Europe PMC fixture title");
  assert.deepEqual(result.missingIdentifiers, []);
});

test("Europe PMC fullTextXML is parsed transiently and never returned or stored", async () => {
  let requestedUrl;
  const result = await fetchEuropePmcFullText("pmc90000003", {
    retries: 0,
    fetchImpl: async (input) => {
      requestedUrl = new URL(input);
      return new Response(licensedFullTextXml());
    },
  });
  assert.match(requestedUrl.pathname, /\/PMC90000003\/fullTextXML$/);
  assert.equal(result.pmcid, "PMC90000003");
  assert.equal(result.fullTextRetrieved, true);
  assert.equal(result.fullTextIncluded, false);
  assert.equal(result.stored, false);
  assert.equal(result.license.status, "identified_permissive_license");
  assert.equal(result.accessAssessment.status, "open_access");
  assert.equal(result.accessAssessment.fullTextStorageAllowed, true);
  assert.equal(JSON.stringify(result).includes("synthetic full text body"), false);
  const unlicensed = await fetchEuropePmcFullText("PMC90000003", {
    retries: 0,
    fetchImpl: async () => new Response(
      "<article><front><article-meta><title-group><article-title>Unlicensed fixture</article-title></title-group></article-meta></front><body><p>private synthetic text</p></body></article>",
    ),
  });
  assert.equal(unlicensed.license.status, "unknown_or_restricted");
  assert.equal(unlicensed.accessAssessment.status, "unknown");
  assert.equal(unlicensed.accessAssessment.fullTextStorageAllowed, false);
  assert.equal(unlicensed.stored, false);
  assert.equal(unlicensed.fullTextIncluded, false);
  await assert.rejects(() => fetchEuropePmcFullText("not-a-pmcid"), /valid PMCID/);
});

test("Crossref DOI resolution reports identifier, title, and year mismatches", async () => {
  const response = {
    message: {
      DOI: "10.0000/other",
      title: ["Synthetic Crossref fixture title"],
      "published-online": { "date-parts": [[2023]] },
    },
  };
  let requestedUrl;
  const mismatch = await resolveCrossrefDoi(
    "https://doi.org/10.0000/requested",
    { title: "Different synthetic title", year: "2024" },
    {
      retries: 0,
      fetchImpl: async (input) => {
        requestedUrl = new URL(input);
        return jsonResponse(response);
      },
    },
  );
  assert.equal(requestedUrl.pathname, "/works/10.0000%2Frequested");
  assert.equal(mismatch.status, "mismatch");
  assert.deepEqual(
    mismatch.comparisons.filter((item) => item.matches === false).map((item) => item.field),
    ["doi", "title", "publicationYear"],
  );

  const matched = await resolveCrossrefDoi("doi: 10.0000/requested", {
    title: "Synthetic Crossref fixture title",
    year: "2023",
  }, {
    retries: 0,
    fetchImpl: async () => jsonResponse({
      message: {
        ...response.message,
        DOI: "10.0000/requested",
      },
    }),
  });
  assert.equal(matched.status, "matched");
  assert.ok(matched.comparisons.every(({ matches }) => matches));
});

test("India discovery uses the official query and does not infer population from source names", async () => {
  process.env.SERPAPI_KEY = FIXTURE_KEY;
  let requested;
  try {
    const result = await searchIndianDermatologyCase("C01", {
      retries: 0,
      fetchImpl: async (input) => {
        requested = new URL(input);
        return jsonResponse({
          organic_results: [{
            title: "Synthetic source listing without population details",
            link: "https://ijdvl.com/synthetic-fixture",
            snippet: "Snippet text is not evidence.",
          }],
        });
      },
    });
    const queryCases = JSON.parse(readFileSync(
      new URL("inputs/query_suite.json", KIT_ROOT),
      "utf8",
    ));
    assert.equal(requested.searchParams.get("q"), queryCases[0].india_query);
    assert.equal(requested.searchParams.get("engine"), "google");
    assert.equal(result.articles[0].populationRelevance.status, "not_assessable");
    assert.equal(result.articles[0].evidenceEligible, false);
    assert.equal("snippet" in result.articles[0], false);

    const explicitPopulation = await searchIndianDermatologyCase("C01", {
      retries: 0,
      fetchImpl: async () => jsonResponse({
        organic_results: [{
          title: "Synthetic study of Indian patients",
          link: "https://ijdvl.com/synthetic-population-fixture",
          snippet: "Still not used to assess population.",
        }],
      }),
    });
    assert.equal(
      explicitPopulation.articles[0].populationRelevance.status,
      "explicit_population_reference",
    );
    assert.equal(explicitPopulation.articles[0].populationRelevance.basis, "title");

    let skippedFetches = 0;
    const skipped = await searchIndianDermatologyCase("C06", {
      fetchImpl: async () => { skippedFetches += 1; },
    });
    assert.equal(skipped.status, "skipped");
    assert.equal(skippedFetches, 0);
  } finally {
    restoreApiKey();
  }
});

function jsonResponse(data) {
  return new Response(JSON.stringify(data), {
    headers: { "content-type": "application/json" },
  });
}

function pubmedXml(pmid, title) {
  return `<PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>${pmid}</PMID><Article><ArticleTitle>${title}</ArticleTitle><Journal><Title>Synthetic test journal</Title><JournalIssue><PubDate><Year>2024</Year></PubDate></JournalIssue></Journal></Article></MedlineCitation><PubmedData><PublicationStatus>epublish</PublicationStatus></PubmedData></PubmedArticle></PubmedArticleSet>`;
}

function licensedFullTextXml() {
  return `<article xmlns:xlink="http://www.w3.org/1999/xlink"><front><article-meta><title-group><article-title>Synthetic full-text fixture title</article-title></title-group><permissions><license xlink:href="https://creativecommons.org/licenses/by/4.0/"><license-p>CC BY</license-p></license></permissions></article-meta></front><body><p>synthetic full text body</p></body></article>`;
}

function restoreApiKey() {
  if (originalApiKey === undefined) {
    delete process.env.SERPAPI_KEY;
  } else {
    process.env.SERPAPI_KEY = originalApiKey;
  }
}
