import { render } from "@solidjs/web";
import App from "../App";
import { installMockFetch } from "./fetch";

installMockFetch();

const root = document.getElementById("root");
if (root) {
    render(() => <App />, root);
}
