/// <reference types="@pureform/bundler/client-web" />
import "material-symbols/outlined.css";
import { PureformProvider } from "@pureform/solid";
import { RouterProvider } from "@tanstack/solid-router";
import { registry } from "virtual:pureform/registry";
import { createAppRouter } from "./router";
import "./styles.css";

export interface AppProps {
    router?: ReturnType<typeof createAppRouter>;
}

let clientRouter: ReturnType<typeof createAppRouter> | undefined;

export default function App(props: AppProps) {
    const router = props.router ?? (clientRouter ??= createAppRouter());
    return (
        <PureformProvider registry={registry}>
            <RouterProvider router={router} />
        </PureformProvider>
    );
}
