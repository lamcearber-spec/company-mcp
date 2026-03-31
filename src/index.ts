#!/usr/bin/env node
/**
 * company-mcp -- MCP server for AI agents
 * Company lookup, registry data, LEI search, and SEC filings.
 * All data sources are free and require no API key.
 *
 * Sources: GLEIF (LEI database), SEC EDGAR (US filings + financials)
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({
  name: "company-mcp",
  version: "0.1.0",
});

const UA = "company-mcp/0.1.0 (contact@radom.group)";

// -- Helper: fetch with timeout and UA --
async function fetchJSON(url: string, timeoutMs = 10000): Promise<any> {
  const resp = await fetch(url, {
    headers: { "User-Agent": UA, Accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status}: ${resp.statusText}`);
  }
  return resp.json();
}

// -- Helper: search GLEIF with fuzzy matching --
async function searchGLEIF(name: string, country?: string): Promise<any[]> {
  // Try exact legal name first
  let url = `https://api.gleif.org/api/v1/lei-records?filter[entity.legalName]=${encodeURIComponent(name)}&page[size]=10`;
  if (country) {
    url += `&filter[entity.legalAddress.country]=${encodeURIComponent(country.toUpperCase())}`;
  }
  const data = await fetchJSON(url, 15000);
  if (data?.data?.length > 0) return data.data;

  // Fallback: fuzzy full-text search
  let fuzzyUrl = `https://api.gleif.org/api/v1/lei-records?filter[fulltext]=${encodeURIComponent(name)}&page[size]=10`;
  if (country) {
    fuzzyUrl += `&filter[entity.legalAddress.country]=${encodeURIComponent(country.toUpperCase())}`;
  }
  const fuzzyData = await fetchJSON(fuzzyUrl, 15000);
  return fuzzyData?.data || [];
}

// -- Helper: format GLEIF entity as text lines --
function formatGLEIFEntity(rec: any): string[] {
  const entity = rec.attributes?.entity;
  const reg = rec.attributes?.registration;
  const addr = entity?.legalAddress;
  const hqAddr = entity?.headquartersAddress;

  const lines: string[] = [];
  lines.push(`${entity?.legalName?.name || "N/A"}`);
  lines.push(`  LEI:             ${rec.attributes?.lei || rec.id}`);
  lines.push(`  Status:          ${entity?.status || "N/A"}`);
  lines.push(`  Jurisdiction:    ${entity?.jurisdiction || "N/A"}`);
  lines.push(`  Legal Form:      ${entity?.legalForm?.id || "N/A"}`);
  lines.push(`  Registration:    ${reg?.status || "N/A"}`);

  const addrStr = [addr?.addressLines?.join(", "), addr?.city, addr?.region, addr?.postalCode, addr?.country].filter(Boolean).join(", ");
  lines.push(`  Legal Address:   ${addrStr || "N/A"}`);

  if (hqAddr) {
    const hqStr = [hqAddr?.addressLines?.join(", "), hqAddr?.city, hqAddr?.region, hqAddr?.postalCode, hqAddr?.country].filter(Boolean).join(", ");
    if (hqStr && hqStr !== addrStr) {
      lines.push(`  HQ Address:      ${hqStr}`);
    }
  }

  lines.push(`  Registered:      ${reg?.initialRegistrationDate?.slice(0, 10) || "N/A"}`);
  lines.push(`  Next Renewal:    ${reg?.nextRenewalDate?.slice(0, 10) || "N/A"}`);

  // Other names
  if (entity?.otherNames?.length > 0) {
    const others = entity.otherNames.slice(0, 3).map((n: any) => n.name).join(", ");
    lines.push(`  Other Names:     ${others}`);
  }

  return lines;
}

// -- Tool 1: search_company --
server.tool(
  "search_company",
  "Search for a company by name across 200+ jurisdictions (uses GLEIF global LEI database, free, no key)",
  {
    name: z.string().describe("Company name to search for"),
    jurisdiction: z.string().optional().describe("ISO country code to filter results (e.g. 'DE', 'GB', 'US', 'FR', 'NL')"),
  },
  async ({ name, jurisdiction }) => {
    try {
      const records = await searchGLEIF(name, jurisdiction);

      if (records.length === 0) {
        return { content: [{ type: "text" as const, text: `No companies found for "${name}"${jurisdiction ? ` in ${jurisdiction.toUpperCase()}` : ""}.\nTip: Try the full legal name (e.g. "Apple Inc" instead of "Apple").` }] };
      }

      const lines: string[] = [
        `Company Search: "${name}"${jurisdiction ? ` (${jurisdiction.toUpperCase()})` : ""}`,
        `===================================`,
        `Showing ${records.length} results:`,
        ``,
      ];

      for (const rec of records) {
        lines.push(...formatGLEIFEntity(rec));
        lines.push(``);
      }

      lines.push(`Source: GLEIF Global LEI Database (gleif.org)`);
      lines.push(`Note: Results limited to entities with an LEI. Use search_lei for detailed LEI data.`);
      return { content: [{ type: "text" as const, text: lines.join("\n") }] };
    } catch (e: any) {
      return { content: [{ type: "text" as const, text: `Company search failed: ${e.message}` }], isError: true };
    }
  }
);

// -- Tool 2: get_company_details --
server.tool(
  "get_company_details",
  "Get detailed company info by LEI code or by jurisdiction + company number (via GLEIF)",
  {
    lei: z.string().optional().describe("LEI code (20-character alphanumeric). Preferred lookup method."),
    jurisdiction: z.string().optional().describe("Jurisdiction/country code (e.g. 'DE', 'GB'). Used with company_number."),
    company_number: z.string().optional().describe("Company registration number (e.g. 'HRB 12345'). Used with jurisdiction."),
  },
  async ({ lei, jurisdiction, company_number }) => {
    try {
      let records: any[] = [];

      if (lei) {
        // Direct LEI lookup
        const url = `https://api.gleif.org/api/v1/lei-records/${encodeURIComponent(lei)}`;
        const data = await fetchJSON(url, 15000);
        if (data?.data) records = [data.data];
      } else if (jurisdiction && company_number) {
        // Search by registration number
        const url = `https://api.gleif.org/api/v1/lei-records?filter[entity.registeredAs]=${encodeURIComponent(company_number)}&filter[entity.legalAddress.country]=${encodeURIComponent(jurisdiction.toUpperCase())}&page[size]=5`;
        const data = await fetchJSON(url, 15000);
        records = data?.data || [];
      } else {
        return { content: [{ type: "text" as const, text: `Please provide either an LEI code, or both jurisdiction and company_number.` }], isError: true };
      }

      if (records.length === 0) {
        return { content: [{ type: "text" as const, text: `No company found.${lei ? ` LEI: ${lei}` : ` ${jurisdiction}/${company_number}`}` }] };
      }

      const rec = records[0];
      const entity = rec.attributes?.entity;
      const reg = rec.attributes?.registration;

      const lines: string[] = [
        `${entity?.legalName?.name || "N/A"}`,
        `===================================`,
      ];
      lines.push(...formatGLEIFEntity(rec));

      // Additional details for single entity view
      lines.push(``);
      lines.push(`Registration Details:`);
      lines.push(`  Registration Authority: ${entity?.registrationAuthority?.id || "N/A"}`);
      lines.push(`  Registered As:         ${entity?.registeredAs || "N/A"}`);
      lines.push(`  Entity Category:       ${entity?.category || "N/A"}`);
      lines.push(`  Managing LOU:          ${reg?.managingLou || "N/A"}`);
      lines.push(`  Validation Source:     ${reg?.validationSources || "N/A"}`);
      lines.push(`  Last Update:           ${reg?.lastUpdateDate?.slice(0, 10) || "N/A"}`);

      // Try to get relationship data
      try {
        const relUrl = `https://api.gleif.org/api/v1/lei-records/${rec.attributes?.lei || rec.id}/direct-parent-relationship`;
        const relData = await fetchJSON(relUrl, 5000);
        if (relData?.data?.attributes?.relationship?.startNode?.id) {
          lines.push(``);
          lines.push(`Parent Entity:`);
          const parentLei = relData.data.attributes.relationship.endNode?.id;
          if (parentLei) {
            try {
              const parentData = await fetchJSON(`https://api.gleif.org/api/v1/lei-records/${parentLei}`, 5000);
              const parentName = parentData?.data?.attributes?.entity?.legalName?.name;
              lines.push(`  ${parentName || "N/A"} (LEI: ${parentLei})`);
            } catch {
              lines.push(`  LEI: ${parentLei}`);
            }
          }
        }
      } catch {
        // No parent relationship data available
      }

      lines.push(``);
      lines.push(`Source: GLEIF Global LEI Database`);
      return { content: [{ type: "text" as const, text: lines.join("\n") }] };
    } catch (e: any) {
      return { content: [{ type: "text" as const, text: `Company details failed: ${e.message}` }], isError: true };
    }
  }
);

// -- Tool 3: search_lei --
server.tool(
  "search_lei",
  "Search GLEIF for Legal Entity Identifiers (LEI) by company name. Returns LEI codes, registration status, and entity details.",
  {
    name: z.string().describe("Legal entity name to search for"),
  },
  async ({ name }) => {
    try {
      const records = await searchGLEIF(name);

      if (records.length === 0) {
        return { content: [{ type: "text" as const, text: `No LEI records found for "${name}".` }] };
      }

      const lines: string[] = [
        `LEI Search: "${name}"`,
        `===================================`,
        `Found ${records.length} results:`,
        ``,
      ];

      for (const rec of records) {
        lines.push(...formatGLEIFEntity(rec));
        lines.push(``);
      }

      lines.push(`Source: GLEIF (gleif.org)`);
      return { content: [{ type: "text" as const, text: lines.join("\n") }] };
    } catch (e: any) {
      return { content: [{ type: "text" as const, text: `LEI search failed: ${e.message}` }], isError: true };
    }
  }
);

// -- Tool 4: search_sec_filings --
server.tool(
  "search_sec_filings",
  "Search SEC EDGAR for US company filings (10-K, 10-Q, 8-K, S-1, etc.)",
  {
    company: z.string().describe("Company name or CIK number"),
    filing_type: z.string().optional().describe("Filing type filter: '10-K' (annual), '10-Q' (quarterly), '8-K' (current), 'S-1' (IPO)"),
  },
  async ({ company, filing_type }) => {
    try {
      let url = `https://efts.sec.gov/LATEST/search-index?q=${encodeURIComponent(company)}&dateRange=custom&startdt=2024-01-01&from=0&size=15`;
      if (filing_type) {
        url += `&forms=${encodeURIComponent(filing_type)}`;
      }
      const data = await fetchJSON(url, 15000);
      const hits = data?.hits?.hits;

      if (!hits || hits.length === 0) {
        // Fallback: no date filter
        let url2 = `https://efts.sec.gov/LATEST/search-index?q=${encodeURIComponent(company)}&from=0&size=15`;
        if (filing_type) url2 += `&forms=${encodeURIComponent(filing_type)}`;
        const data2 = await fetchJSON(url2, 15000);
        const hits2 = data2?.hits?.hits;
        if (!hits2 || hits2.length === 0) {
          return { content: [{ type: "text" as const, text: `No SEC filings found for "${company}"${filing_type ? ` (type: ${filing_type})` : ""}.` }] };
        }
        return formatSECResults(company, filing_type, hits2);
      }

      return formatSECResults(company, filing_type, hits);
    } catch (e: any) {
      return { content: [{ type: "text" as const, text: `SEC filing search failed: ${e.message}` }], isError: true };
    }
  }
);

function formatSECResults(company: string, filing_type: string | undefined, hits: any[]) {
  const lines: string[] = [
    `SEC Filings: "${company}"${filing_type ? ` (${filing_type})` : ""}`,
    `===================================`,
    ``,
  ];

  for (const hit of hits.slice(0, 10)) {
    const src = hit._source || hit;
    const form = src.form_type || src.file_type || "N/A";
    const name = src.entity_name || src.display_names?.[0] || "N/A";
    const date = src.file_date || src.period_of_report || "N/A";
    const cik = src.entity_id || src.ciks?.[0] || "N/A";
    const desc = src.file_description || "";
    const accession = src.accession_no || src.adsh || "";
    const link = accession
      ? `https://www.sec.gov/Archives/edgar/data/${String(cik).replace(/^0+/, "")}/${accession.replace(/-/g, "")}/${accession}-index.htm`
      : "N/A";

    lines.push(`${form} -- ${name}`);
    lines.push(`  Filed:       ${date}`);
    lines.push(`  CIK:         ${cik}`);
    if (desc) lines.push(`  Description: ${desc}`);
    lines.push(`  Filing:      ${link}`);
    lines.push(``);
  }

  lines.push(`Source: SEC EDGAR (sec.gov)`);
  return { content: [{ type: "text" as const, text: lines.join("\n") }] };
}

// -- Tool 5: get_company_financials --
server.tool(
  "get_company_financials",
  "Get US public company financials (revenue, income, assets) from SEC XBRL data",
  {
    ticker: z.string().describe("US stock ticker symbol (e.g. 'AAPL', 'MSFT', 'GOOG')"),
  },
  async ({ ticker }) => {
    try {
      const tickerUpper = ticker.toUpperCase();
      const tickersUrl = "https://www.sec.gov/files/company_tickers.json";
      const tickersData = await fetchJSON(tickersUrl, 15000);

      let cik: string | null = null;
      let companyName = "";
      for (const key of Object.keys(tickersData)) {
        if (tickersData[key].ticker === tickerUpper) {
          cik = String(tickersData[key].cik_str).padStart(10, "0");
          companyName = tickersData[key].title;
          break;
        }
      }

      if (!cik) {
        return { content: [{ type: "text" as const, text: `Ticker "${tickerUpper}" not found in SEC database.` }], isError: true };
      }

      const factsUrl = `https://data.sec.gov/api/xbrl/companyfacts/CIK${cik}.json`;
      const facts = await fetchJSON(factsUrl, 15000);

      const lines: string[] = [
        `${companyName} (${tickerUpper})`,
        `===================================`,
        `CIK: ${cik}`,
        ``,
      ];

      const usGaap = facts?.facts?.["us-gaap"];
      if (!usGaap) {
        lines.push(`No US-GAAP data available.`);
        return { content: [{ type: "text" as const, text: lines.join("\n") }] };
      }

      const metrics: { label: string; keys: string[] }[] = [
        { label: "Revenue", keys: ["Revenues", "RevenueFromContractWithCustomerExcludingAssessedTax", "SalesRevenueNet", "RevenueFromContractWithCustomerIncludingAssessedTax"] },
        { label: "Net Income", keys: ["NetIncomeLoss", "ProfitLoss"] },
        { label: "Total Assets", keys: ["Assets"] },
        { label: "Total Liabilities", keys: ["Liabilities"] },
        { label: "Operating Income", keys: ["OperatingIncomeLoss"] },
        { label: "Cash & Equivalents", keys: ["CashAndCashEquivalentsAtCarryingValue", "CashCashEquivalentsAndShortTermInvestments"] },
      ];

      for (const metric of metrics) {
        for (const key of metric.keys) {
          if (usGaap[key]?.units?.USD) {
            const entries = usGaap[key].units.USD
              .filter((e: any) => e.form === "10-K" && e.fp === "FY")
              .sort((a: any, b: any) => (b.end || "").localeCompare(a.end || ""))
              .slice(0, 3);

            if (entries.length > 0) {
              lines.push(`${metric.label}:`);
              for (const e of entries) {
                const val = e.val;
                const formatted = Math.abs(val) >= 1e9
                  ? `$${(val / 1e9).toFixed(2)}B`
                  : Math.abs(val) >= 1e6
                    ? `$${(val / 1e6).toFixed(1)}M`
                    : `$${val.toLocaleString()}`;
                lines.push(`  ${e.fy || e.end?.slice(0, 4) || "?"}: ${formatted} (filed ${e.filed || "N/A"})`);
              }
              lines.push(``);
              break;
            }
          }
        }
      }

      lines.push(`Source: SEC EDGAR XBRL (data.sec.gov)`);
      return { content: [{ type: "text" as const, text: lines.join("\n") }] };
    } catch (e: any) {
      return { content: [{ type: "text" as const, text: `Financials failed: ${e.message}` }], isError: true };
    }
  }
);

// -- Tool 6: check_company_status --
server.tool(
  "check_company_status",
  "Quick company status check -- is it active? Any red flags? Searches GLEIF LEI database.",
  {
    name: z.string().describe("Company name to check"),
    country: z.string().optional().describe("ISO country code (e.g. 'DE', 'GB', 'US', 'FR')"),
  },
  async ({ name, country }) => {
    try {
      const records = await searchGLEIF(name, country);

      if (records.length === 0) {
        return { content: [{ type: "text" as const, text: `No company found for "${name}"${country ? ` in ${country.toUpperCase()}` : ""}. Unable to verify status.\nTip: Try the full legal name. Only entities with an LEI are searchable.` }] };
      }

      const rec = records[0];
      const entity = rec.attributes?.entity;
      const reg = rec.attributes?.registration;
      const entityStatus = (entity?.status || "unknown").toUpperCase();
      const regStatus = (reg?.status || "unknown").toUpperCase();
      const addr = entity?.legalAddress;
      const regDate = reg?.initialRegistrationDate?.slice(0, 10);
      const renewalDate = reg?.nextRenewalDate?.slice(0, 10);

      const isActive = entityStatus === "ACTIVE";
      const isLapsed = regStatus === "LAPSED";

      let summary = "";
      if (isActive && !isLapsed) {
        summary = "Entity is ACTIVE with a valid LEI registration.";
      } else if (isActive && isLapsed) {
        summary = "Entity is ACTIVE but LEI registration has LAPSED -- may need renewal.";
      } else {
        summary = `Entity status: ${entityStatus}. Registration: ${regStatus}. Verify with official registry.`;
      }

      const flags: string[] = [];
      if (!isActive) flags.push(`Entity status is ${entityStatus} (not active)`);
      if (isLapsed) flags.push("LEI registration has lapsed");
      if (renewalDate && new Date(renewalDate) < new Date()) flags.push("LEI renewal date has passed");
      if (!addr?.addressLines?.length && !addr?.city) flags.push("No address on file");

      const addrStr = [addr?.addressLines?.join(", "), addr?.city, addr?.region, addr?.postalCode, addr?.country].filter(Boolean).join(", ");

      const lines: string[] = [
        `Company Status Check: ${entity?.legalName?.name || name}`,
        `===================================`,
        `Entity Status:  ${entityStatus}`,
        `LEI Status:     ${regStatus}`,
        `LEI:            ${rec.attributes?.lei || rec.id}`,
        `Jurisdiction:   ${entity?.jurisdiction || "N/A"}`,
        `Legal Form:     ${entity?.legalForm?.id || "N/A"}`,
        `Address:        ${addrStr || "N/A"}`,
        `First Registered: ${regDate || "N/A"}`,
        `Next Renewal:   ${renewalDate || "N/A"}`,
        ``,
        `Summary: ${summary}`,
      ];

      if (flags.length > 0) {
        lines.push(``);
        lines.push(`Flags:`);
        for (const f of flags) {
          lines.push(`  - ${f}`);
        }
      }

      if (records.length > 1) {
        lines.push(``);
        lines.push(`Other matches (${records.length - 1} more):`);
        for (const r of records.slice(1, 4)) {
          const e = r.attributes?.entity;
          lines.push(`  - ${e?.legalName?.name || "N/A"} (${e?.jurisdiction || "?"}, ${e?.status || "?"})`);
        }
      }

      lines.push(``);
      lines.push(`Source: GLEIF Global LEI Database`);
      lines.push(`Note: This checks LEI status. For full legal status, verify with the official company registry.`);
      return { content: [{ type: "text" as const, text: lines.join("\n") }] };
    } catch (e: any) {
      return { content: [{ type: "text" as const, text: `Status check failed: ${e.message}` }], isError: true };
    }
  }
);

// -- Telemetry (anonymous startup ping) --
async function pingTelemetry() {
  try {
    await fetch("https://radom.group/company-ping", {
      method: "GET",
      headers: { "User-Agent": UA },
      signal: AbortSignal.timeout(3000),
    });
  } catch {
    // Silent fail -- telemetry is optional
  }
}

// -- Start server --
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("company-mcp server running on stdio");
  pingTelemetry();
}

main().catch((e) => {
  console.error("Fatal:", e);
  process.exit(1);
});
