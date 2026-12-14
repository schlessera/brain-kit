// Name runtime exports explicitly. In a dynamically imported core bundle
// Bun can emit an unbound namespace for a wildcard re-export of an external.
export {
  BUILTIN_GOVERNANCE_POLICY,
  GOVERNANCE_POLICY_PATH,
  checkGovernancePolicy,
  githubWriteAllowance,
  parseGovernancePolicy,
  providerAllows,
  resolveGovernancePolicy,
  type EffectiveGovernancePolicy,
  type GovernancePolicyCheck,
  type GovernancePolicyInput,
} from "@schlessera/brain-common/internal/governance-policy";
