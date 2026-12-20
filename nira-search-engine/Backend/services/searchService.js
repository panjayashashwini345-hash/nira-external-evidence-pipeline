
const SERPAPI_URL = "https://serpapi.com/search.json";

export async function searchWeb(query) {
  // 1. Validate search query
  if (typeof query !== "string" || !query.trim()) {
    throw new Error("A valid search query is required.");
  }

  const cleanQuery = query.trim();

  if (cleanQuery.length > 300) {
    throw new Error("Search query must be 300 characters or less.");
  }

  // 2. Check API credentials
  const apiKey = process.env.SERPAPI_KEY;

  if (!apiKey) {
    throw new Error("SERPAPI_KEY is missing in environment configuration.");
  }

  // 3. Prepare search parameters
  const params = new URLSearchParams({
    engine: "google",
    q: cleanQuery,
    api_key: apiKey,
    gl: "in",
    hl: "en",
  });

  // 4. Set request timeout
  const controller = new AbortController();

  const timeout = setTimeout(() => {
    controller.abort();
  }, 15000);

  try {
    // 5. Send request to SerpApi
    const response = await fetch(`${SERPAPI_URL}?${params}`, {
      method: "GET",
      signal: controller.signal,
    });

    // 6. Check HTTP response
    if (!response.ok) {
      throw new Error(
        `SerpApi request failed with status ${response.status}`
      );
    }

    // 7. Read response
    const data = await response.json();

    if (data.error) {
      throw new Error("SerpApi returned an API error.");
    }

    // 8. Normalize search results
    const results = Array.isArray(data.organic_results)
      ? data.organic_results
      : [];

    return results.map((item) => ({
      title: item.title || "",
      link: item.link || "",
      snippet: item.snippet || "",
    }));

  } catch (error) {
    if (error.name === "AbortError") {
      throw new Error("SerpApi request timed out after 15 seconds.");
    }

    if (error instanceof SyntaxError) {
      throw new Error("Invalid JSON response received from SerpApi.");
    }

    if (error.message?.startsWith("SerpApi")) {
      throw error;
    }

    throw new Error("Unable to connect to SerpApi. Please try again.");

  } finally {
    // 9. Always clear timeout
    clearTimeout(timeout);
  }
}
