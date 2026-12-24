import {
    parseAliasConfig,
    parseCustomDomainConfig,
    parseGcDefaults,
    parseGovernanceConfig,
    parseHeartbeatConfig,
    parseSchemaCheckConfig,
} from "@launchpad-kit/services";

// Runs when the server initializes, before it accepts a request: a removed setting stops the
// process here instead of failing every request later.
export function validateStartupSettings() {
    // Also refuses the removed names. A bad deployment or alias setting stops the process here.
    parseAliasConfig(process.env);
    parseCustomDomainConfig(process.env);
    parseGcDefaults(process.env);
    parseGovernanceConfig(process.env);
    parseSchemaCheckConfig(process.env);
    parseHeartbeatConfig(process.env, "controller");
}
