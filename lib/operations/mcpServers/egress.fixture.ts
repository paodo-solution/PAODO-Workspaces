// Runs inside a container for egress.integration.test.ts: the real credential proxy, plus the API its tests call.
// Only two things differ from proxyEntry.ts: it may reach that local API, and trusts the test CA it is signed by.
import fs from "fs";
import https from "https";
import { CredentialProxy } from "@/lib/infra/proxy/credentialProxy";
import { ensureCA, signDomainCert } from "@/lib/infra/proxy/proxyCA";
import { reloadInternetAccessPolicy } from "@/lib/infra/proxy/internetAccessPolicy";
import { getWorkspaceRules, loadSecretPrivateKey } from "@/lib/infra/proxy/workspaceSecretRules";
import { listSecretWorkspaceIds, reloadSecretStore } from "@/lib/infra/security/workspaceSecretStore";

const caDir = process.env.PAODO_PROXY_CA_ROOT!;
ensureCA(caDir, { strictExisting: true });
loadSecretPrivateKey();

// Says whether the real key arrived, and echoes it, so the tests see that the echo is redacted.
https
  .createServer(signDomainCert("api.allowed.test"), (req, res) => {
    const key = req.headers["x-api-key"];
    res.end(JSON.stringify({ authorized: key === process.env.REAL_KEY, echo: key ?? null }));
  })
  .listen(443);

const proxy = new CredentialProxy({
  blockDestination: () => false,
  upstreamCa: fs.readFileSync(`${caDir}/ca.crt`, "utf-8"),
});
const reload = () => {
  reloadSecretStore();
  reloadInternetAccessPolicy();
  for (const id of listSecretWorkspaceIds()) proxy.setRules(id, getWorkspaceRules(id));
};
reload();
setInterval(reload, 200);
proxy.listen(9998);
