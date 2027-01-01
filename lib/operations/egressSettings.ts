// What a caller may send for internet access and allowed domains, whoever it is for: a workspace or an MCP server.
// How each applies them is its own (workspace/egress.ts, mcpServers/access.ts).
import { AppError } from "@/lib/errors/appError";
import { isValidDomain, normalizeDomain } from "@/lib/workspace/domain";

const invalid = (message: string) => new AppError("WORKSPACE_UPDATE_INVALID", message);

export function validateInternetAccess(value: unknown): boolean {
  if (typeof value !== "boolean") throw invalid("internetAccess must be true or false");
  return value;
}

export const MAX_ALLOWED_DOMAINS = 100;

export function validateDomainRestriction(value: unknown): boolean {
  if (typeof value !== "boolean") throw invalid("domainRestriction must be true or false");
  return value;
}

/** Normalized and deduplicated, in the caller's order; the whole list is refused if one entry is. */
export function validateAllowedDomains(value: unknown): string[] {
  if (!Array.isArray(value)) throw invalid("allowedDomains must be a list of domains");
  if (value.length > MAX_ALLOWED_DOMAINS) {
    throw invalid(`allowedDomains takes at most ${MAX_ALLOWED_DOMAINS} domains`);
  }
  const domains: string[] = [];
  for (const raw of value) {
    if (typeof raw !== "string" || !isValidDomain(raw)) {
      throw invalid(
        `allowedDomains: ${JSON.stringify(raw)} is not a public hostname like api.vercel.com (no wildcard or IP)`,
      );
    }
    const domain = normalizeDomain(raw);
    if (!domains.includes(domain)) domains.push(domain);
  }
  return domains;
}
