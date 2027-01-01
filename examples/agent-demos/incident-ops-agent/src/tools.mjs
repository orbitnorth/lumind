import { getCustomerImpact, getRecentDeploys, getServiceStatus, listServices, lookupRunbook, openIncident, postUpdate } from "./data.mjs";

export const TOOL_DEFS = [
  { name: "list_services", description: "List known services with owners and channels.", input: {} },
  { name: "get_service_status", description: "Get current status for a service.", input: { service: "string" } },
  { name: "get_recent_deploys", description: "Get recent deploys for a service.", input: { service: "string" } },
  { name: "lookup_runbook", description: "Find runbook steps for a service and symptom.", input: { service: "string", symptom: "string" } },
  { name: "get_customer_impact", description: "Get customer impact for a service.", input: { service: "string" } },
  { name: "open_incident", description: "Open an incident.", input: { service: "string", severity: "string", summary: "string" } },
  { name: "post_update", description: "Post an incident update.", input: { incidentId: "string", message: "string" } },
];

export async function executeTool(name, args) {
  switch (name) {
    case "list_services": return listServices();
    case "get_service_status": return getServiceStatus(args.service);
    case "get_recent_deploys": return getRecentDeploys(args.service);
    case "lookup_runbook": return lookupRunbook(args.service, args.symptom);
    case "get_customer_impact": return getCustomerImpact(args.service);
    case "open_incident": return openIncident(args);
    case "post_update": return postUpdate(args);
    default: return { error: `Unknown tool: ${name}` };
  }
}

export function renderToolsForPrompt() {
  return TOOL_DEFS.map((t) => `- ${t.name}: ${t.description} input=${JSON.stringify(t.input)}`).join("\n");
}
