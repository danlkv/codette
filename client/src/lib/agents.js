// SPDX-License-Identifier: Apache-2.0

// Hosts predating agent selection only serve Claude.
export const legacyAgents = [{ id: 'claude', name: 'Claude' }];

export function agentName(agents, id = 'claude') {
  return agents.find(agent => agent.id === id)?.name ?? id;
}
