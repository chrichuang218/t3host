import { eligibleAccounts, inspectCage } from "../../src/modules/claude-bridge/guard";
export function cageFixture() {
  const report = {
    id: "test-report",
    run_id: "test-run",
    configuration: "configuration",
    checks: [
      "egress_policy",
      "proxy_transport",
      "dns_transport",
      "guest_settings",
      "browser_settings",
      "filesystem_boundary",
      "management_boundary",
      "fail_closed",
      "udp_policy",
      "ipv6_policy",
      "exit_consistency",
    ].map((id) => ({ id, critical: true, state: "passed" })),
  };
  const status = {
    ready: true,
    vm_running: true,
    local_vm_storage: true,
    environment_update_required: false,
    network_paused: false,
    network_open: true,
    network_error: "",
    projects: ["E:\\Develop\\Example Project"],
    safety: {
      exit_ip: "192.0.2.75",
      report,
      gate: {
        run_id: report.run_id,
        configuration: report.configuration,
        mode: "open",
        policy_verified: true,
        until: new Date(Date.now() + 90_000).toISOString(),
        report,
      },
    },
  };
  const node = { name: "Example node", id: "a".repeat(24), blocked_reason: "" };
  const proxy = {
    active: true,
    running: true,
    state: "ready",
    network_open: true,
    udp_blocked: true,
    ipv6_blocked: true,
    revision: "r1",
    selected: node.id,
    route: [node.id],
    sources: [{ nodes: [node] }],
  };
  const account = {
    number: 1,
    id: "b".repeat(24),
    profile_id: "c".repeat(24),
    source: "managed",
    status: "ready",
    email: "demo@example.invalid",
    organization: "Demo",
    enabled: false,
    proxy_node_id: "",
    code_unlinked: false,
  };
  const registry = { accounts: [account] };
  const inspect = () => inspectCage(eligibleAccounts(registry)[0].id, status, proxy, registry);

  return { proxy, status, report, account, registry, node, inspect };
}
