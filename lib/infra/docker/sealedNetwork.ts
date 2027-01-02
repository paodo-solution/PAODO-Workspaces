// The Docker network untrusted code runs on: `--internal` cuts the internet, and `isolated` (Docker 28+) the host,
// whose bridge address would otherwise open any service listening on all interfaces.
const GATEWAY_MODES = ["ipv4", "ipv6"].map((family) => `com.docker.network.bridge.gateway_mode_${family}`);

/** `docker network create` arguments, before the labels and the name. */
export const SEALED_NETWORK_ARGS: readonly string[] = [
  "--driver",
  "bridge",
  "--internal",
  ...GATEWAY_MODES.flatMap((mode) => ["--opt", `${mode}=isolated`]),
];

/** `docker network inspect` template: "true" when sealed, "false" for a network made before these options. */
export const SEALED_FORMAT = `{{and .Internal ${GATEWAY_MODES.map((mode) => `(eq (index .Options "${mode}") "isolated")`).join(" ")}}}`;
