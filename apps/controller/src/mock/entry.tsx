import { render } from "@solidjs/web";
import App from "../App";
import { installMockFetch } from "./api";

installMockFetch();

const root = document.getElementById("root");
if (root) {
    render(() => <App />, root);
}
