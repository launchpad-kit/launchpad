export interface MockAccount {
    name: string;
    email: string;
    password: string;
    instanceRole: "operator" | "support" | "user";
    summary: string;
}

export const MOCK_ACCOUNTS: readonly MockAccount[] = [
    {
        name: "Maya Lin",
        email: "operator@launchpad.local",
        password: "launchpad-demo-123",
        instanceRole: "operator",
        summary: "Operator · Owner (Acme Cloud), Deployer (Northstar Labs), Viewer (Meridian)",
    },
    {
        name: "Alex Rivera",
        email: "alex@launchpad.local",
        password: "launchpad-demo-123",
        instanceRole: "user",
        summary: "User · Admin (Acme Cloud), Owner (Northstar Labs)",
    },
    {
        name: "Sam Patel",
        email: "sam@launchpad.local",
        password: "launchpad-demo-123",
        instanceRole: "user",
        summary: "User · Deployer (Acme Cloud), Owner (Meridian)",
    },
    {
        name: "Jordan Kim",
        email: "jordan@launchpad.local",
        password: "launchpad-demo-123",
        instanceRole: "user",
        summary: "User · Viewer (Acme Cloud)",
    },
    {
        name: "Riley Chen",
        email: "riley@launchpad.local",
        password: "launchpad-demo-123",
        instanceRole: "support",
        summary: "Support · Read-only Instance Status, Users & Global Settings",
    },
] as const;

export const PRIMARY_MOCK_ACCOUNTS = MOCK_ACCOUNTS.slice(0, 2);
