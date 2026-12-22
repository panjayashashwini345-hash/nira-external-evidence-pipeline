
import express from "express";
import { searchGoogleScholar, searchWeb } from "../services/searchService.js";

import {
  searchPubMed,
  fetchPubMedDetails
} from "../providers/pubmedProvider.js";
import {
  fetchEuropePmcFullText,
  searchEuropePmc,
  fetchEuropePmcDetails
} from "../providers/europePmcProvider.js";
import {
  resolveCrossrefDoi,
  searchCrossref,
  fetchCrossrefDetails
} from "../providers/crossrefProvider.js";
import {
  searchIndianDermatology,
  searchIndianDermatologyCase,
} from "../providers/indianDermatologyProvider.js";
import {
  searchUnifiedEvidence,
  fetchUnifiedEvidenceByIdentifiers
} from "../services/unifiedEvidenceService.js";
import {
  deduplicateEvidenceRecords,
  normalizeEvidenceRecords,
} from "../services/evidenceNormalizationService.js";
import { verifyPublication } from "../services/publicationVerificationService.js";
import { detectDuplicatePublications } from "../services/duplicateDetectionService.js";
import { checkPublicationIntegrity } from "../services/publicationIntegrityService.js";
import { assessEvidence } from "../services/evidenceAssessmentService.js";
import {
  assessClaimEligibility,
  ClaimEligibilityError,
} from "../services/claimEligibilityService.js";
import { searchEvidenceWithFallback } from "../services/providerOrchestrationService.js";
import {
  ContextValidationError,
  processContextResearch,
} from "../services/contextValidationService.js";
import { resolvePublicationIdentity } from "../services/publicationIdentityService.js";
import {
  ReviewerWorkflowError,
} from "../services/reviewerWorkflowService.js";
import {
  redactSecretText,
  sanitizeUntrustedData,
} from "../services/secretRedactionService.js";

const router = express.Router();

// 1. Google / SerpApi Search
router.get("/", async (req, res) => {
  try {
    const query = req.query.q;

    if (!query) {
      return res.status(400).json({
        success: false,
        message: "Search query is required"
      });
    }

    const results = await searchWeb(query);

    res.json({
      success: true,
      provider: "SerpApi",
      query,
      totalResults: results.length,
      results
    });

  } catch (error) {
    console.error("Search error:", redactSecretText(error.message));
    const statusCode = error.statusCode || (error.errorCategory === "rate_limited" ? 429 : 502);
    res.status(statusCode).json({
      success: false,
      message: "Search failed",
      error: safeRouteError(error)
    });
  }
});

// GET /api/search/google-scholar?q=...
router.get("/google-scholar", async (req, res) => {
  try {
    if (typeof req.query.q !== "string" || !req.query.q.trim()) {
      return res.status(400).json({
        success: false,
        message: "Google Scholar search query is required",
      });
    }
    const results = await searchGoogleScholar(req.query.q);
    return res.json({
      success: true,
      provider: "SerpApi Google Scholar",
      query: req.query.q.trim(),
      totalResults: results.length,
      results,
      evidenceEligible: false,
    });
  } catch (error) {
    const statusCode = error.statusCode || (error.errorCategory === "rate_limited" ? 429 : 502);
    return res.status(statusCode).json({
      success: false,
      message: "Google Scholar search failed",
      error: safeRouteError(error),
    });
  }
});

// 2. PubMed Search (ESearch)
router.get("/pubmed", async (req, res) => {
  try {
    const query = req.query.q;

    if (!query) {
      return res.status(400).json({
        success: false,
        message: "PubMed search query is required"
      });
    }

    const results = await searchPubMed(query, 10);

    res.json({
      success: true,
      ...results
    });

  } catch (error) {
    console.error("PubMed search error:", redactSecretText(error.message));

    res.status(error.statusCode || 500).json({
      success: false,
      message: "PubMed search failed",
      error: redactSecretText(error.message)
    });
  }
});

// 3. PubMed Publication Details (EFetch)
router.get("/pubmed/details", async (req, res) => {
  try {
    const ids = req.query.ids;

    if (ids === undefined) {
      return res.status(400).json({
        success: false,
        message: "PubMed publication IDs are required"
      });
    }

    const idValues = Array.isArray(ids) ? ids : [ids];
    if (!idValues.every((id) => typeof id === "string")) {
      return res.status(400).json({
        success: false,
        message: "Provide PubMed IDs as a comma-separated list or repeated ids parameters"
      });
    }

    const publicationIds = idValues.flatMap((id) => id.split(",").map((value) => value.trim()));

    const results = await fetchPubMedDetails(publicationIds);

    res.json({
      success: true,
      ...results
    });

  } catch (error) {
    console.error("PubMed EFetch error:", redactSecretText(error.message));

    res.status(error.statusCode || 500).json({
      success: false,
      message: "Unable to fetch PubMed publication details",
      error: redactSecretText(error.message)
    });
  }
});

// 4. Europe PMC Search
router.get("/europepmc", async (req, res) => {
  try {
    const limit = req.query.limit === undefined ? 10 : Number(req.query.limit);
    const results = await searchEuropePmc(req.query.q, limit);

    res.json({
      success: true,
      ...results
    });
  } catch (error) {
    console.error("Europe PMC search error:", redactSecretText(error.message));

    res.status(error.statusCode || 500).json({
      success: false,
      message: "Europe PMC search failed",
      error: redactSecretText(error.message)
    });
  }
});

// 5. Europe PMC Publication Details
router.get("/europepmc/details", async (req, res) => {
  try {
    const identifiers = [];
    for (const type of ["pmid", "pmcid", "doi"]) {
      const rawValues = req.query[type];
      if (rawValues === undefined) {
        continue;
      }

      const values = Array.isArray(rawValues) ? rawValues : [rawValues];
      if (!values.every((value) => typeof value === "string")) {
        return res.status(400).json({
          success: false,
          message: "Provide PMID, PMCID, or DOI values as strings"
        });
      }

      identifiers.push(
        ...values.flatMap((value) =>
          value.split(",").map((item) => ({ type, value: item.trim() }))
        )
      );
    }

    const results = await fetchEuropePmcDetails(identifiers);

    res.json({
      success: true,
      ...results
    });
  } catch (error) {
    console.error("Europe PMC details error:", redactSecretText(error.message));

    res.status(error.statusCode || 500).json({
      success: false,
      message: "Unable to fetch Europe PMC publication details",
      error: redactSecretText(error.message)
    });
  }
});

// 6. Crossref Search
router.get("/crossref", async (req, res) => {
  try {
    const limit = req.query.limit === undefined ? 10 : Number(req.query.limit);
    const results = await searchCrossref(req.query.q, limit);

    res.json({
      success: true,
      ...results
    });
  } catch (error) {
    console.error("Crossref search error:", redactSecretText(error.message));

    res.status(error.statusCode || 500).json({
      success: false,
      message: "Crossref search failed",
      error: redactSecretText(error.message)
    });
  }
});

// 7. Crossref Publication Details
router.get("/crossref/details", async (req, res) => {
  try {
    const rawDois = req.query.doi;
    const dois = rawDois === undefined
      ? []
      : Array.isArray(rawDois)
        ? rawDois
        : [rawDois];

    if (!dois.every((doi) => typeof doi === "string")) {
      return res.status(400).json({
        success: false,
        message: "Provide DOI values as strings"
      });
    }

    const results = await fetchCrossrefDetails(dois);

    res.json({
      success: true,
      ...results
    });
  } catch (error) {
    console.error("Crossref details error:", redactSecretText(error.message));

    res.status(error.statusCode || 500).json({
      success: false,
      message: "Unable to fetch Crossref publication details",
      error: redactSecretText(error.message)
    });
  }
});

// GET /api/search/crossref/resolve?doi=...&title=...&year=...
router.get("/crossref/resolve", async (req, res) => {
  try {
    if (typeof req.query.doi !== "string") {
      return res.status(400).json({ success: false, message: "A single DOI is required" });
    }
    if (req.query.title !== undefined && typeof req.query.title !== "string") {
      return res.status(400).json({ success: false, message: "title must be a string" });
    }
    if (req.query.year !== undefined && typeof req.query.year !== "string") {
      return res.status(400).json({ success: false, message: "year must be a string" });
    }
    const result = await resolveCrossrefDoi(req.query.doi, {
      title: req.query.title,
      year: req.query.year,
    });
    return res.json({ success: true, ...result });
  } catch (error) {
    const statusCode = error.statusCode || 502;
    return res.status(statusCode).json({
      success: false,
      message: statusCode === 400
        ? redactSecretText(error.message)
        : "Crossref DOI resolution failed",
    });
  }
});

// 8. Indian Dermatology Research Source Discovery
router.get("/indian-dermatology", async (req, res) => {
  try {
    const limit = req.query.limit === undefined ? 10 : Number(req.query.limit);
    const results = await searchIndianDermatology(req.query.q, limit);

    res.json({
      success: true,
      ...results
    });
  } catch (error) {
    console.error("Indian dermatology discovery error:", redactSecretText(error.message));

    res.status(error.statusCode || 500).json({
      success: false,
      message: "Indian dermatology publication discovery failed",
      error: redactSecretText(error.message),
      sourceErrors: sanitizeUntrustedData(error.sourceErrors || [])
    });
  }
});

// GET /api/search/indian-dermatology/case?caseId=C01
router.get("/indian-dermatology/case", async (req, res) => {
  try {
    if (typeof req.query.caseId !== "string") {
      return res.status(400).json({ success: false, message: "An official caseId is required" });
    }
    const result = await searchIndianDermatologyCase(req.query.caseId);
    return res.json({ success: true, ...result });
  } catch (error) {
    return res.status(error.statusCode || 502).json({
      success: false,
      message: error.statusCode === 400
        ? redactSecretText(error.message)
        : "Indian source discovery failed",
    });
  }
});

// GET /api/search/europepmc/fulltext/:pmcid
router.get("/europepmc/fulltext/:pmcid", async (req, res) => {
  try {
    const result = await fetchEuropePmcFullText(req.params.pmcid);
    return res.json({ success: true, ...result });
  } catch (error) {
    const statusCode = error.statusCode || 502;
    return res.status(statusCode).json({
      success: false,
      message: statusCode === 400
        ? redactSecretText(error.message)
        : "Europe PMC full-text retrieval failed",
    });
  }
});

// POST /api/search/publication/identity with { records: [...] }
router.post("/publication/identity", (req, res) => {
  const body = req.body;
  if (!isRecordBody(body) ||
    Object.keys(body).some((field) => !["records", "providerUnavailable"].includes(field)) ||
    !Array.isArray(body.records) ||
    (body.providerUnavailable !== undefined && typeof body.providerUnavailable !== "boolean")) {
    return res.status(400).json({
      success: false,
      message: "Provide records as an array and optional boolean providerUnavailable.",
    });
  }
  try {
    const result = resolvePublicationIdentity(body.records, {
      providerUnavailable: body.providerUnavailable === true,
    });
    return res.json({ success: true, ...result });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode === 400
        ? redactSecretText(error.message)
        : "Publication identity resolution failed",
    });
  }
});

// 9. Unified Normalized Evidence Search and Identifier Lookup
router.get("/evidence", async (req, res) => {
  try {
    const rawIdentifiers = [];
    for (const type of ["pmid", "pmcid", "doi"]) {
      const rawValues = req.query[type];
      if (rawValues === undefined) {
        continue;
      }

      const values = Array.isArray(rawValues) ? rawValues : [rawValues];
      if (!values.every((value) => typeof value === "string")) {
        return res.status(400).json({
          success: false,
          message: "PMID, PMCID, and DOI values must be strings"
        });
      }

      rawIdentifiers.push(
        ...values.flatMap((value) => {
          const parts = type === "doi" ? [value] : value.split(",");
          return parts.map((item) => ({ type, value: item.trim() }));
        })
      );
    }

    if (rawIdentifiers.length > 0) {
      if (req.query.q !== undefined || req.query.providers !== undefined) {
        return res.status(400).json({
          success: false,
          message: "Use either q or publication identifiers; provider selection applies to searches"
        });
      }

      const results = await fetchUnifiedEvidenceByIdentifiers(rawIdentifiers);
      return res.json({
        success: true,
        ...results
      });
    }

    if (req.query.providers !== undefined && typeof req.query.providers !== "string") {
      return res.status(400).json({
        success: false,
        message: "providers must be a comma-separated string"
      });
    }

    const providerKeys = req.query.providers === undefined
      ? undefined
      : req.query.providers.split(",").map((provider) => provider.trim());
    const limit = req.query.limit === undefined ? 10 : Number(req.query.limit);
    const results = await searchUnifiedEvidence(req.query.q, limit, providerKeys);

    res.json({
      success: true,
      ...results
    });
  } catch (error) {
    console.error("Unified evidence error:", redactSecretText(error.message));

    res.status(error.statusCode || 500).json({
      success: false,
      message: "Unified evidence request failed",
      error: redactSecretText(error.message),
      sourceErrors: sanitizeUntrustedData(error.sourceErrors || [])
    });
  }
});

// GET /api/search/evidence/resilient?q=skin%20barrier&providers=pubmed,crossref
router.get("/evidence/resilient", async (req, res) => {
  const integerOptions = {};
  for (const name of ["limit", "timeoutMs", "retries", "retryDelayMs"]) {
    const rawValue = req.query[name];
    if (rawValue === undefined) {
      continue;
    }
    if (typeof rawValue !== "string" || !/^\d+$/.test(rawValue)) {
      return res.status(400).json({
        success: false,
        message: `${name} must be a non-negative integer`,
      });
    }
    integerOptions[name] = Number(rawValue);
  }

  if (req.query.providers !== undefined && typeof req.query.providers !== "string") {
    return res.status(400).json({
      success: false,
      message: "providers must be a comma-separated string",
    });
  }

  try {
    const providers = req.query.providers === undefined
      ? undefined
      : req.query.providers.split(",").map((provider) => provider.trim());
    const result = await searchEvidenceWithFallback(req.query.q, {
      ...integerOptions,
      providers,
    });
    return res.status(result.success ? 200 : 502).json(result);
  } catch (error) {
    const statusCode = error.statusCode || 500;
    return res.status(statusCode).json({
      success: false,
      message: statusCode === 400
        ? redactSecretText(error.message)
        : "Resilient evidence search failed.",
    });
  }
});

// POST /api/search/context/validate with { contextId: "C01" } or { context: {...} }.
// Research is disabled by default; executeResearch:true opts into policy-approved search.
router.post("/context/validate", async (req, res) => {
  const body = req.body;
  if (!isRecordBody(body)) {
    return res.status(400).json({
      success: false,
      message: "Provide a context object or context ID in a JSON object.",
    });
  }
  const allowedRequestFields = ["context", "contextId", "executeResearch"];
  if (Object.keys(body).some((field) => !allowedRequestFields.includes(field)) ||
    (body.context !== undefined && body.contextId !== undefined) ||
    (body.context === undefined && body.contextId === undefined)) {
    return res.status(400).json({
      success: false,
      message: "Provide exactly one of context or contextId, plus optional executeResearch.",
    });
  }

  const context = body.context !== undefined
    ? body.context
    : { contextId: body.contextId };
  try {
    const result = await processContextResearch(context, {
      executeResearch: body.executeResearch,
    });
    return res.json({
      success: true,
      ...result,
    });
  } catch (error) {
    const statusCode = error instanceof ContextValidationError
      ? error.statusCode
      : error.statusCode || 500;
    return res.status(statusCode).json({
      success: false,
      message: statusCode === 400
        ? redactSecretText(error.message)
        : "Context validation or routing failed.",
      issues: error.issues || [],
    });
  }
});

// GET /api/search/publication/verify?doi=...&pmid=...&pmcid=...
// Supply at least one identifier; any supplied identifiers must describe the same publication.
router.get("/publication/verify", async (req, res) => {
  try {
    const identifiers = {};
    for (const field of ["doi", "pmid", "pmcid"]) {
      const value = req.query[field];
      if (value === undefined) {
        continue;
      }
      if (typeof value !== "string") {
        return res.status(400).json({
          success: false,
          message: `Provide a single ${field.toUpperCase()} value`
        });
      }
      identifiers[field] = value;
    }

    const result = await verifyPublication(identifiers);
    res.json({
      success: true,
      ...result
    });
  } catch (error) {
    const statusCode = error.statusCode || 500;
    res.status(statusCode).json({
      success: false,
      message: statusCode === 400
        ? redactSecretText(error.message)
        : "Publication verification request failed."
    });
  }
});

// POST /api/search/evidence/duplicates with a record, a record array, or { records: [...] }.
router.post("/evidence/duplicates", async (req, res) => {
  try {
    const records = isRecordBody(req.body) && req.body.records !== undefined
      ? req.body.records
      : req.body;
    const result = detectDuplicatePublications(records);
    res.json({
      success: true,
      ...result
    });
  } catch (error) {
    const statusCode = error.statusCode || 500;
    res.status(statusCode).json({
      success: false,
      message: statusCode === 400
        ? redactSecretText(error.message)
        : "Duplicate publication detection failed."
    });
  }
});

// GET /api/search/publication/integrity?doi=...&pmid=...&pmcid=...
router.get("/publication/integrity", async (req, res) => {
  try {
    const identifiers = {};
    for (const field of ["doi", "pmid", "pmcid"]) {
      const value = req.query[field];
      if (value === undefined) {
        continue;
      }
      if (typeof value !== "string") {
        return res.status(400).json({
          success: false,
          message: `Provide a single ${field.toUpperCase()} value`
        });
      }
      identifiers[field] = value;
    }

    const result = await checkPublicationIntegrity(identifiers);
    res.json({
      success: true,
      ...result
    });
  } catch (error) {
    const statusCode = error.statusCode || 500;
    res.status(statusCode).json({
      success: false,
      message: statusCode === 400
        ? redactSecretText(error.message)
        : "Publication integrity check failed."
    });
  }
});

// GET /api/search/evidence/assessment?doi=...&pmid=...&pmcid=...
router.get("/evidence/assessment", async (req, res) => {
  try {
    const identifiers = {};
    for (const field of ["doi", "pmid", "pmcid"]) {
      const value = req.query[field];
      if (value === undefined) {
        continue;
      }
      if (typeof value !== "string") {
        return res.status(400).json({
          success: false,
          message: `Provide a single ${field.toUpperCase()} value`
        });
      }
      identifiers[field] = value;
    }

    const integrityResult = await checkPublicationIntegrity(identifiers);
    const sourceRecords = integrityResult.providerResults.flatMap((provider) =>
      provider.publicationRecords
    );
    const records = sourceRecords.length
      ? deduplicateEvidenceRecords(sourceRecords)
      : normalizeEvidenceRecords([identifiers]);
    const assessment = assessEvidence(records, {
      integrityResults: integrityResult,
      providerFailures: integrityResult.providerFailures,
    });

    res.json({
      success: true,
      ...assessment,
      publicationIntegrity: integrityResult,
    });
  } catch (error) {
    const statusCode = error.statusCode || 500;
    res.status(statusCode).json({
      success: false,
      message: statusCode === 400
        ? redactSecretText(error.message)
        : "Evidence assessment failed."
    });
  }
});

// POST /api/search/evidence/assessment with a record, record array, or { records: [...] }.
router.post("/evidence/assessment", (req, res) => {
  try {
    const records = isRecordBody(req.body) && req.body.records !== undefined
      ? req.body.records
      : req.body;
    const assessment = assessEvidence(records);
    res.json({
      success: true,
      ...assessment,
    });
  } catch (error) {
    const statusCode = error.statusCode || 500;
    res.status(statusCode).json({
      success: false,
      message: statusCode === 400
        ? redactSecretText(error.message)
        : "Evidence assessment failed."
    });
  }
});

// POST /api/search/claim/eligibility with { record, identityResult?, integrityResult? }.
router.post("/claim/eligibility", (req, res) => {
  const body = req.body;
  if (!isRecordBody(body) ||
    Object.keys(body).some((field) =>
      !["record", "identityResult", "integrityResult"].includes(field)
    ) ||
    !isRecordBody(body.record)) {
    return res.status(400).json({
      success: false,
      message: "Provide a record and optional identityResult and integrityResult objects.",
    });
  }
  try {
    const assessment = assessClaimEligibility(body.record, {
      identityResult: body.identityResult,
      integrityResult: body.integrityResult,
    });
    return res.json({
      success: true,
      ...assessment,
    });
  } catch (error) {
    const statusCode = error instanceof ClaimEligibilityError
      ? error.statusCode
      : 500;
    return res.status(statusCode).json({
      success: false,
      message: statusCode === 400
        ? error.message
        : "Claim eligibility assessment failed.",
    });
  }
});

// Reviewer identity must come from trusted authentication middleware, never the request body.
router.post("/evidence/review", async (req, res) => {
  const body = req.body;
  if (!isRecordBody(body) ||
    Object.keys(body).some((field) => !["recordId", "decision", "reason"].includes(field))) {
    return res.status(400).json({
      success: false,
      message: "Provide only recordId, decision, and reason.",
    });
  }
  const workflow = req.app.locals.reviewerWorkflow;
  const reviewer = req.auth?.reviewer;
  if (!workflow || !reviewer) {
    return res.status(403).json({
      success: false,
      message: "An authenticated authorized reviewer is required.",
    });
  }
  try {
    const result = await workflow.recordDecision({
      ...body,
      reviewer,
    });
    return res.json({ success: true, ...result });
  } catch (error) {
    const statusCode = error instanceof ReviewerWorkflowError
      ? error.statusCode
      : 500;
    return res.status(statusCode).json({
      success: false,
      message: statusCode === 400 || statusCode === 409
        ? redactSecretText(error.message)
        : "Evidence review decision could not be recorded.",
    });
  }
});

router.get("/evidence/review/:recordId/audit", async (req, res) => {
  const workflow = req.app.locals.reviewerWorkflow;
  const reviewer = req.auth?.reviewer;
  if (!workflow || !reviewer) {
    return res.status(403).json({
      success: false,
      message: "An authenticated authorized reviewer is required.",
    });
  }
  try {
    const events = await workflow.getAuditHistory({
      recordId: req.params.recordId,
      reviewer,
    });
    return res.json({
      success: true,
      recordId: req.params.recordId,
      events,
      appendOnly: true,
      productionEligible: false,
    });
  } catch (error) {
    const statusCode = error instanceof ReviewerWorkflowError
      ? error.statusCode
      : 500;
    return res.status(statusCode).json({
      success: false,
      message: statusCode === 400
        ? redactSecretText(error.message)
        : "Evidence review audit history is unavailable.",
    });
  }
});

function isRecordBody(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function safeRouteError(error) {
  const message = typeof error?.message === "string"
    ? error.message
    : "External provider request failed.";
  return redactSecretText(message).slice(0, 500);
}

export default router;
