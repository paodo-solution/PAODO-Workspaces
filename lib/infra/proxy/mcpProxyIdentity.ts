// How an MCP server's cage names itself to the credential proxy. Its code can read that identity, so it is signed
// for one network and a short time: copied anywhere else, a workspace included, it opens nothing.
import net from "net";
import { deriveProxySecret } from "./proxyCA";

const PREFIX = "mcp_";

/** The key of an MCP server's internet policy and secrets, beside the workspaces' plain ids. */
export const mcpPrincipal = (serverId: string): string => `${PREFIX}${serverId}`;
export const isMcpPrincipal = (principal: string): boolean => principal.startsWith(PREFIX);

// mcp_<server id>_<subnet address>_<subnet bits>_<expiry, epoch ms>
const USERNAME = /^(mcp_[A-Za-z0-9-]+)_([0-9.]+)_(\d{1,2})_(\d+)$/;

/** `subnet` is the IPv4 range of the server's own Docker network, like 172.20.0.0/16. */
export function mcpProxyCredentials(serverId: string, subnet: string, expiresAt: number) {
  const [address, bits] = subnet.split("/");
  const username = `${mcpPrincipal(serverId)}_${address}_${bits}_${expiresAt}`;
  if (!parse(username)) throw new Error(`cannot sign a proxy identity for ${serverId} on ${subnet}`);
  return { username, secret: deriveProxySecret(username) };
}

function parse(username: string) {
  const match = USERNAME.exec(username);
  if (!match) return null;
  const [, principal, address, bits, expiresAt] = match;
  if (!net.isIPv4(address) || Number(bits) > 32) return null;
  const subnet = new net.BlockList();
  subnet.addSubnet(address, Number(bits), "ipv4");
  return { principal, subnet, expiresAt: Number(expiresAt) };
}

// Whose policy and secrets a connection gets, or null to refuse it. The caller has verified the signature.
export function principalOf(username: string, remoteAddress: string | undefined, now = Date.now()): string | null {
  if (!isMcpPrincipal(username)) return username;
  const identity = parse(username);
  if (!identity || now >= identity.expiresAt) return null;
  const from = remoteAddress?.replace(/^::ffff:/i, "") ?? "";
  return net.isIPv4(from) && identity.subnet.check(from, "ipv4") ? identity.principal : null;
}
