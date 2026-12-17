/// <reference types="@pureform/bundler/client-web" />
import "material-symbols/outlined.css";
import { PureformProvider } from "@pureform/solid";
import { RouterProvider } from "@tanstack/solid-router";
import { registry } from "virtual:pureform/registry";
import { createAppRouter } from "./router";
import "./styles.css";

const router = createAppRouter();

export default function App() {
    return (
        <PureformProvider registry={registry}>
            <RouterProvider router={router} />
        </PureformProvider>
    );
}
