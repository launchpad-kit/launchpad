import type { Generated } from "kysely";

export const INITIAL_SCHEMA_MIGRATION = "20261124_001_initial_schema";

// Auth tables are owned by Better Auth; only columns Launchpad reads or writes
// directly are described. Their column names are camelCase, ours are snake_case.
export interface UserTable {
    id: string;
    name: string;
    email: string;
    emailVerified: boolean;
    image: string | null;
    createdAt: Generated<Date>;
    updatedAt: Generated<Date>;
    role: "user" | "support" | "operator";
    disabled_at: Generated<Date | null>;
}

export interface AccountTable {
    id: string;
    accountId: string;
    providerId: string;
    userId: string;
    password: string | null;
    createdAt: Generated<Date>;
    updatedAt: Date;
}

export interface SessionTable {
    id: string;
    userId: string;
    createdAt: Date;
    expiresAt: Generated<Date>;
}

export interface AuditEventTable {
    id: Generated<string>;
    occurred_at: Generated<Date>;
    actor: string;
    action: string;
    target_type: string;
    target_id: string;
    organization_id: string | null;
    detail: string | null;
}

export interface LoginAttemptTable {
    key: string;
    window_start: Date;
    count: number;
}

export interface OrganizationTable {
    id: string;
    name: string;
    slug: string;
    logo: string | null;
    createdAt: Date;
    metadata: string | null;
}

export type OrganizationRole = "owner" | "admin" | "deployer" | "viewer";

export interface MemberTable {
    id: string;
    organizationId: string;
    userId: string;
    role: OrganizationRole;
    createdAt: Date;
}

export interface ProjectTable {
    id: Generated<string>;
    organization_id: string;
    slug: string;
    name: string;
    created_by: string;
    created_at: Generated<Date>;
}

export interface InvitationTable {
    id: Generated<string>;
    organization_id: string;
    email: string;
    role: OrganizationRole;
    token_hash: string;
    invited_by: string;
    created_at: Generated<Date>;
    expires_at: Date;
    accepted_at: Date | null;
    revoked_at: Date | null;
}

export interface ApiKeyTable {
    id: Generated<string>;
    organization_id: string;
    created_by: string;
    member_id: string | null;
    name: string;
    prefix: string;
    secret_hash: string;
    scopes: string[];
    project_ids: string[] | null;
    created_at: Generated<Date>;
    expires_at: Date;
    revoked_at: Date | null;
    last_used_at: Date | null;
}

export interface ArtifactTable {
    id: Generated<string>;
    organization_id: string;
    digest: string;
    size_bytes: string | number;
    expanded_bytes: string | number;
    entry_count: number;
    storage_key: string;
    created_by: string;
    created_at: Generated<Date>;
    // Set once the stored archive has been collected; the row stays as a record.
    collected_at: Date | null;
}

export interface ArtifactProjectTable {
    artifact_id: string;
    organization_id: string;
    project_id: string;
    created_at: Generated<Date>;
}

export interface AppTable {
    id: Generated<string>;
    organization_id: string;
    project_id: string;
    slug: string;
    state: Generated<"active" | "shutting-down" | "deleted">;
    deleted_at: Date | null;
    created_by: string;
    created_at: Generated<Date>;
}

export type DeploymentStatus =
    | "queued"
    | "preparing"
    | "building"
    | "deploying"
    | "verifying"
    | "succeeded"
    | "failed"
    | "cancelled"
    | "reconciliation-needed";

export type DeploymentStep =
    | "app"
    | "build"
    | "configure"
    | "load"
    | "prepare"
    | "publish"
    | "verify";

export type DeploymentUnitRuntime = "static" | "workerd" | "container";
export type DeploymentUnitStatus = "pending" | "prepared" | "removed" | "failed";

export interface DeploymentUnitTable {
    id: Generated<string>;
    organization_id: string;
    deployment_id: string;
    name: string;
    runtime: DeploymentUnitRuntime;
    artifact_id: string | null;
    spec: unknown;
    target_ref: unknown | null;
    status: Generated<DeploymentUnitStatus>;
    created_at: Generated<Date>;
    updated_at: Generated<Date>;
}

export interface DeploymentTable {
    id: Generated<string>;
    organization_id: string;
    app_id: string;
    app_name: string;
    hostname: string;
    artifact_id: string;
    spa: Generated<boolean>;
    manifest: unknown | null;
    status: Generated<DeploymentStatus>;
    attempt: Generated<number>;
    fence: Generated<string>;
    image_tag: string | null;
    image_id: string | null;
    preview_expires_at: Date;
    last_unpinned_at: Date | null;
    desired_state: Generated<"active" | "deleting" | "deleted">;
    deleted_at: Date | null;
    failure_code: string | null;
    failure_message: string | null;
    requested_by: string;
    created_at: Generated<Date>;
    updated_at: Generated<Date>;
    finished_at: Date | null;
    lease_owner: string | null;
    lease_expires_at: Date | null;
    step_done: DeploymentStep | null;
    step_pending: DeploymentStep | null;
}

export interface AppDeploymentEventTable {
    id: Generated<string>;
    organization_id: string;
    deployment_id: string;
    seq: number;
    phase: string;
    level: Generated<"info" | "warn" | "error">;
    message: string;
    created_at: Generated<Date>;
}

export type DeletionStatus = "queued" | "running" | "succeeded" | "reconciliation-needed";
export type DeletionStep = "destroy" | "images" | "unpublish" | "remove-units";

export interface DeploymentDeletionOperationTable {
    id: Generated<string>;
    organization_id: string;
    app_id: string;
    deployment_id: string;
    reason: "manual" | "expired" | "shutdown" | "evicted";
    status: Generated<DeletionStatus>;
    attempt: Generated<number>;
    // Only ever goes up, one per claim; `attempt` is the retry budget and can be reset.
    fence: Generated<string>;
    // null: the system (scheduled expiry)
    requested_by: string | null;
    failure_code: string | null;
    failure_message: string | null;
    lease_owner: string | null;
    lease_expires_at: Date | null;
    step_done: DeletionStep | null;
    step_pending: DeletionStep | null;
    created_at: Generated<Date>;
    updated_at: Generated<Date>;
    finished_at: Date | null;
}

export interface InstanceStateTable {
    key: string;
    value: string;
    set_at: Generated<Date>;
}

export interface AppSettingTable {
    key: string;
    value: string;
    updated_at: Generated<Date>;
}

export type SettingScopeLevel = "global" | "organization" | "project" | "app";
export type SettingConstraintKind = "max" | "min" | "boolean-disable-only" | "none";
export type SettingChildPolicy = "hidden" | "locked" | "editable";

export interface RuntimeSettingMetaTable {
    key: string;
    label: string;
    description: string;
    category: string;
    value_schema: unknown;
    allowed_scopes: SettingScopeLevel[];
    constraint_kind: SettingConstraintKind;
    default_value: unknown;
    default_child_policy: SettingChildPolicy;
    env_var: string | null;
    ui_hints: Record<string, unknown>;
    updated_at: Generated<Date>;
}

export interface RuntimeSettingTable {
    id: Generated<string>;
    scope_level: SettingScopeLevel;
    organization_id: string | null;
    project_id: string | null;
    app_id: string | null;
    key: string;
    value: unknown | null;
    child_policy: SettingChildPolicy | null;
    updated_by: string | null;
    updated_at: Generated<Date>;
}

export type AliasState =
    | "unbound"
    | "bound"
    | "binding"
    | "binding-uncertain"
    | "withdrawing"
    | "withdrawal-uncertain"
    | "withdrawn";

export type AliasKind = "generated" | "custom";
export type DomainVerificationState = "pending" | "verified";
export type DomainTlsStatus = "none" | "pending" | "active" | "error";

export interface AppAliasTable {
    id: Generated<string>;
    organization_id: string;
    app_id: string;
    kind: Generated<AliasKind>;
    slug: string | null;
    hostname: string;
    state: Generated<AliasState>;
    target_deployment_id: string | null;
    reserved_generation: Generated<string>;
    committed_generation: Generated<string>;
    verification_state: Generated<DomainVerificationState>;
    verification_token: string | null;
    verified_at: Date | null;
    tls_status: Generated<DomainTlsStatus>;
    tls_error: string | null;
    tls_updated_at: Date | null;
    created_by: string;
    created_at: Generated<Date>;
    updated_at: Generated<Date>;
}

export interface PromotionOperationTable {
    id: Generated<string>;
    organization_id: string;
    app_id: string;
    alias_id: string;
    action: "bind" | "withdraw";
    idempotency_key: string;
    previous_target_deployment_id: string | null;
    desired_target_deployment_id: string | null;
    expected_generation: string;
    generation: string;
    status: Generated<
        | "queued"
        | "applying"
        | "verifying"
        | "succeeded"
        | "failed"
        | "reconciliation-needed"
        | "superseded"
    >;
    attempt: Generated<number>;
    fence: Generated<string>;
    lease_owner: string | null;
    lease_expires_at: Date | null;
    step_pending: "dispatch" | "verify" | null;
    step_done: "dispatch" | "verify" | null;
    supersedes_operation_id: string | null;
    superseded_by_operation_id: string | null;
    failure_code: string | null;
    failure_message: string | null;
    observed_epoch: string | null;
    observed_generation: string | null;
    observed_operation_id: string | null;
    observed_target_deployment_id: string | null;
    requested_by: string;
    created_at: Generated<Date>;
    updated_at: Generated<Date>;
    finished_at: Date | null;
}

export interface HostnameReservationTable {
    hostname: string;
    owner_kind: "deployment" | "alias";
    owner_id: string;
    organization_id: string;
    created_at: Generated<Date>;
    released_at: Date | null;
}

export interface AppNameReservationTable {
    app_name: string;
    owner_kind: "deployment";
    owner_id: string;
    organization_id: string;
    created_at: Generated<Date>;
    released_at: Date | null;
}

export interface IdempotencyKeyTable {
    organization_id: string;
    principal: string;
    endpoint: string;
    key: string;
    request_hash: string;
    resource_id: string | null;
    created_at: Generated<Date>;
    expires_at: Date;
}

export interface VerificationTable {
    id: string;
    identifier: string;
    value: string;
    expiresAt: Date;
}

// One row per worker name; the worker writes facts and the controller derives the state.
export interface WorkerHeartbeatTable {
    name: string;
    run_id: string;
    started_at: Date;
    seen_at: Date;
    stopped_at: Date | null;
    beat_seconds: number;
}

export interface ProjectEnvVarTable {
    id: Generated<string>;
    organization_id: string;
    project_id: string;
    unit_name: Generated<string>;
    key: string;
    secret: Generated<boolean>;
    key_id: string;
    ciphertext: string;
    created_by: string;
    created_at: Generated<Date>;
    updated_at: Generated<Date>;
}

export interface DeploymentUnitEnvTable {
    id: Generated<string>;
    organization_id: string;
    deployment_id: string;
    unit_name: string;
    key: string;
    secret: Generated<boolean>;
    key_id: string;
    ciphertext: string;
    created_at: Generated<Date>;
}

export interface Database {
    verification: VerificationTable;
    organization_invitation: InvitationTable;
    api_key: ApiKeyTable;
    artifact: ArtifactTable;
    artifact_project: ArtifactProjectTable;
    app: AppTable;
    deployment: DeploymentTable;
    deployment_unit: DeploymentUnitTable;
    project_env_var: ProjectEnvVarTable;
    deployment_unit_env: DeploymentUnitEnvTable;
    app_deployment_event: AppDeploymentEventTable;
    deployment_deletion_operation: DeploymentDeletionOperationTable;
    app_alias: AppAliasTable;
    promotion_operation: PromotionOperationTable;
    hostname_reservation: HostnameReservationTable;
    app_name_reservation: AppNameReservationTable;
    instance_state: InstanceStateTable;
    app_setting: AppSettingTable;
    runtime_setting_meta: RuntimeSettingMetaTable;
    runtime_setting: RuntimeSettingTable;
    idempotency_key: IdempotencyKeyTable;
    organization: OrganizationTable;
    member: MemberTable;
    project: ProjectTable;
    login_attempt: LoginAttemptTable;
    user: UserTable;
    account: AccountTable;
    session: SessionTable;
    audit_event: AuditEventTable;
    worker_heartbeat: WorkerHeartbeatTable;
}
