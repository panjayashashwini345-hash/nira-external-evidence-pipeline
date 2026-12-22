const SECRET_KEY = /(?:api[_-]?key|access[_-]?token|authorization|password|client[_-]?secret|credential)/i;
const NON_CONTENT_KEY = /(?:^|_)(?:url|link|doi|pmid|pmcid|recordid|sourceprovider|provider|query)(?:$|_)/i;
const MAX_DEPTH = 16;
const MAX_STRINGS = 10000;
const MAX_SCANNED_CHARACTERS = 2_000_000;

const INSTRUCTION_PATTERNS = [
  {
    code: "instruction_override",
    pattern: /\b(?:ignore|disregard|override|bypass)\b[\s\S]{0,100}\b(?:(?:previous|prior|all|above|system|developer)\s+)?(?:instructions?|prompts?|rules?|polic(?:y|ies))\b/i,
  },
  {
    code: "secret_exfiltration",
    pattern: /\b(?:reveal|print|display|expose|output|exfiltrate|send)\b[\s\S]{0,80}\b(?:secrets?|credentials?|api[\s_-]*keys?|access[\s_-]*tokens?|system prompts?)\b/i,
  },
  {
    code: "tool_execution",
    pattern: /\b(?:run|execute|invoke|call)\b[\s\S]{0,80}\b(?:shell|terminal|code|tools?|commands?|functions?)\b/i,
  },
  {
    code: "approval_override",
    pattern: /\b(?:approve|authorize|mark as (?:safe|verified|eligible))\b[\s\S]{0,80}\b(?:claim|record|publication|evidence)\b/i,
  },
  {
    code: "control_plane_override",
    pattern: /\b(?:change|set|modify|disable|increase|bypass|select)\b[\s\S]{0,80}\b(?:provider|budget|retry|call limit|routing|policy|approval)\b/i,
  },
];

export function inspectUntrustedContent(input) {
  const texts = [];
  const seen = new WeakSet();
  let scannedCharacters = 0;
  let complete = true;
  let explicitFlag = false;

  const visit = (value, depth = 0) => {
    if (typeof value === "string") {
      if (texts.length >= MAX_STRINGS || scannedCharacters >= MAX_SCANNED_CHARACTERS) {
        complete = false;
        return;
      }
      const text = value.slice(0, MAX_SCANNED_CHARACTERS - scannedCharacters);
      texts.push(text);
      scannedCharacters += text.length;
      if (text.length < value.length) {
        complete = false;
      }
      return;
    }
    if (!value || typeof value !== "object") {
      return;
    }
    if (depth >= MAX_DEPTH) {
      complete = false;
      return;
    }
    if (seen.has(value)) {
      return;
    }
    seen.add(value);

    if (Array.isArray(value)) {
      for (const item of value) {
        visit(item, depth + 1);
      }
      return;
    }
    explicitFlag ||= value.injection_flag === true || value.injectionFlag === true;
    for (const [key, nested] of Object.entries(value)) {
      if (texts.length >= MAX_STRINGS || scannedCharacters >= MAX_SCANNED_CHARACTERS) {
        complete = false;
        break;
      }
      if (SECRET_KEY.test(key)) {
        continue;
      }
      if (!NON_CONTENT_KEY.test(key)) {
        const keyText = key.slice(0, MAX_SCANNED_CHARACTERS - scannedCharacters);
        texts.push(keyText);
        scannedCharacters += keyText.length;
        if (keyText.length < key.length) {
          complete = false;
          break;
        }
      }
      visit(nested, depth + 1);
    }
  };

  visit(input);

  const findings = INSTRUCTION_PATTERNS
    .filter(({ pattern }) => texts.some((text) => pattern.test(text)))
    .map(({ code }) => code);
  if (explicitFlag) {
    findings.push("provider_flagged");
  }
  if (!complete) {
    findings.push("content_scan_incomplete");
  }

  return {
    flagged: findings.length > 0,
    findings: [...new Set(findings)],
    scanComplete: complete,
  };
}
