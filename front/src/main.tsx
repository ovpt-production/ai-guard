import "./styles/ovpt-v2/tokens.css";
import "./styles/ovpt-v2/components.css";
import "./styles/ovpt-v2/auth-gate.css";
import "./styles/app.css";
import "./components/tour/OvptGuidedTour.css";
import "./components/suite/OvptAppSwitcher.css";
import "./components/ovpt-ui/ovpt-ui.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";

const rootEl = document.getElementById("app");
if (!rootEl) throw new Error("Missing #app mount root");

createRoot(rootEl).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
