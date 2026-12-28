import { createToaster } from "@pureform/solid-web/toast";

export const toaster = createToaster({
    placement: "bottom-end",
    max: 4,
    duration: 5000,
});
