import { createHash, randomUUID } from "node:crypto";
import { HetznerVmError, invalid, object, positiveId, type HetznerHttp } from "./client";

const OWNER = "paws-installation";
const CLAIM = "paws-firewall-claim";

/* Invariant: The host must persist the winning claim before returning true. It must not expire or
 * permit a new claimant after an uncertain provider response.
 */
export type HetznerFirewallClaims = {
  read(): Promise<string | null>;
  claim(value: string): Promise<boolean>;
};

function emptyFirewall(value: unknown) {
  const fw = object(value);
  if (!fw || !positiveId(fw.id) || !Array.isArray(fw.rules)) throw invalid("firewall");
  if (fw.rules.length !== 0)
    throw new HetznerVmError(
      "firewall",
      "firewall",
      "Hetzner requires an empty Cloud Firewall rule list to block new inbound traffic and allow runner egress.",
    );
  return { id: fw.id, fw };
}

export function createHetznerFirewall(
  installation: string,
  explicitId: number | undefined,
  claims: HetznerFirewallClaims | undefined,
) {
  const name = `paws-ingress-deny-${createHash("sha256").update(installation).digest("hex").slice(0, 32)}`;
  async function owned(http: HetznerHttp, id: number, claim: string) {
    const { fw } = emptyFirewall(object(await http.request("GET", `/firewalls/${id}`))?.firewall);
    const labels = object(fw.labels);
    if (
      fw.id !== id ||
      fw.name !== name ||
      labels?.[OWNER] !== installation ||
      labels[CLAIM] !== claim ||
      !Array.isArray(fw.applied_to) ||
      fw.applied_to.some((entry) => {
        const resource = object(entry);
        return resource?.type !== "server" || !positiveId(object(resource.server)?.id);
      })
    )
      throw new HetznerVmError(
        "firewall",
        "firewall",
        "Hetzner managed firewall ownership or attachments do not match.",
      );
    return id;
  }

  async function list(http: HetznerHttp) {
    const rsp = object(
      await http.request("GET", `/firewalls?name=${encodeURIComponent(name)}&per_page=2`),
    );
    const firewalls = rsp?.firewalls;
    const page = object(object(rsp?.meta)?.pagination);
    if (!Array.isArray(firewalls) || page === null || page.next_page !== null)
      throw invalid("firewall");
    if (firewalls.length > 1)
      throw new HetznerVmError(
        "firewall",
        "firewall",
        "Multiple Hetzner managed firewalls have the same name.",
      );
    const fw = object(firewalls[0]);
    if (firewalls.length === 0) return null;
    if (fw?.name !== name || !positiveId(fw.id)) throw invalid("firewall");
    return fw.id;
  }

  return async function firewall(http: HetznerHttp, create = false): Promise<number> {
    if (explicitId !== undefined) {
      const { id } = emptyFirewall(
        object(await http.request("GET", `/firewalls/${explicitId}`))?.firewall,
      );
      if (id !== explicitId) throw invalid("firewall");
      return id;
    }
    if (!claims)
      throw new HetznerVmError(
        "firewall",
        "invalid_config",
        "Hetzner managed firewall needs durable creation claims.",
      );
    const priorClaim = await claims.read();
    const existing = await list(http);
    if (existing !== null) {
      // Invariant: Reread; another process may have created it since the first read.
      const ownerClaim = priorClaim ?? (await claims.read());
      if (ownerClaim === null)
        throw new HetznerVmError(
          "firewall",
          "firewall",
          "This Hetzner firewall name already exists without a Paws creation claim.",
        );
      return owned(http, existing, ownerClaim);
    }
    if (priorClaim !== null || !create) {
      throw new HetznerVmError(
        "firewall",
        "missing",
        priorClaim === null
          ? "The managed Hetzner firewall has not been created yet."
          : "The managed Hetzner firewall create is unresolved or the firewall is missing. Check the provider before resetting its claim.",
      );
    }
    const claim = randomUUID();
    if (!(await claims.claim(claim)))
      throw new HetznerVmError(
        "firewall",
        "locked",
        "Another worker claimed Hetzner managed firewall creation; reconcile before retrying.",
      );
    /* Invariant: Never resend this POST, including after a lost response. Find the exact labeled
     * resource on the next attempt, or require operator recovery.
     */
    const response = await http.request("POST", "/firewalls", {
      name,
      labels: { [OWNER]: installation, [CLAIM]: claim },
      rules: [],
      apply_to: [],
    });
    const { id } = emptyFirewall(object(response)?.firewall);
    if ((await list(http)) !== id) throw invalid("firewall");
    return owned(http, id, claim);
  };
}
