# PRD — PAODO MCP Servers

**Status:** Draft
**Related:** [Agent network](../accepted/prd-agent-network.md)

## Problem

Today an agent can only act on external systems through the shell, where nothing constrains which actions it takes or with which arguments. We want the option to give it MCP tools we designed instead, so that for those actions, what it can do and with which arguments is decided by us rather than by the agent.

## Goal

PAODO hosts MCP servers as gateways, shown as nodes of the agent graph. An edge from an MCP to a workspace gives its agent the MCP's tools: access and arguments are checked outside the sandbox, credentials stay in one place, and a sealed workspace acts outside only through them.

- **PAODO MCP server**: a gateway to one system. It holds the agent's instructions, the system's secrets, and the tools it owns. The workspace agent is the client.
- **Tool**: one business action, self-contained. An adapter, not an application: it checks, translates and calls. Business logic stays in the system or in a workspace.

## Requirements

- Create, edit and delete PAODO MCP servers and their tools; connect an MCP to a workspace with an edge, and revoke it by deleting the edge.
- Two screens: the MCP (instructions, tools, secrets), then one tool, edited like a tool today.
- Arguments are checked against the tool's contract before it runs, and results after.
- The platform makes the calls, never the sandbox: the MCP's secrets never reach it.
- Tools run isolated and get only their MCP's secrets, as tokens the credential proxy swaps for the real values. Internet access, allowed domains and secrets are set per MCP, as for a workspace, and are off by default.
- The edge chooses which of the MCP's tools its workspace gets.
- Every call is logged with tool, arguments, result, workspace, conversation and origin.
- Everything is doable through the API and the CLI, except two things. Secret values are entered in the UI only, so an agent writing a tool never holds one: the CLI shows their names and domains. And the CLI never runs a tool: it configures, a workspace's agent calls.

## Open questions

- Tool naming for the agent; where tools run; skill vs tool boundary; external clients connecting to a PAODO MCP server; tools declared without code when they make one HTTP call.
