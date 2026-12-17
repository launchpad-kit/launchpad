export const OPERATOR_ROLE = "operator";
export const CLIENT_IP_HEADER = "x-launchpad-client-ip";

export {
    allowLoginAttempt,
    allowResetRequest,
    hit,
    LOGIN_RULES,
    RESET_RULE,
    type ThrottleRule,
} from "./login-throttle";
export type { Auth } from "./create-auth";
