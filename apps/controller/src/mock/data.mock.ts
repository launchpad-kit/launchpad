import { getMockStore } from "./store";

export async function listOrganizationsFn() {
    return getMockStore().listMyOrganizations();
}

export async function getOperatorStatusFn() {
    return getMockStore().getOperatorStatus();
}

export async function getOrganizationContextFn(orgId: string) {
    return getMockStore().getOrganizationContext(orgId);
}

export async function getOrganizationViewFn(orgId: string) {
    return getMockStore().getOrganizationView(orgId);
}

export async function getFeaturesFn() {
    return {
        emailRecovery: true,
        invitations: true,
        docs: false,
    };
}

export async function getInvitationPreviewFn(token: string) {
    return getMockStore().previewInvitation(token);
}
