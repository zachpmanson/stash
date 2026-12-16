import React, { useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { Tooltip } from "@base-ui/react/tooltip";
import { App } from "./App.js";

type State = "open" | "closing" | "closed" | "failed";
const logoutKey = "stash.logout";

function Session() {
  const [state, setState] = useState<State>("open");

  useEffect(() => {
    const changed = (event: StorageEvent) => {
      // Unmount before a pending lookup can resume and prompt or save.
      if (event.key === logoutKey) flushSync(() => setState("closed"));
    };
    // A frozen page can miss a logout in another tab. Hide private content
    // before caching and require a fresh authenticated navigation on return.
    const freeze = (event: PageTransitionEvent) => {
      if (event.persisted) document.body.hidden = true;
    };
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) window.location.reload();
    };
    window.addEventListener("pagehide", freeze);
    window.addEventListener("storage", changed);
    window.addEventListener("pageshow", restored);
    return () => {
      window.removeEventListener("pagehide", freeze);
      window.removeEventListener("storage", changed);
      window.removeEventListener("pageshow", restored);
    };
  }, []);

  function logout() {
    setState("closing"); // Unmount the workspace, including its refresh timers.
    // Caddy owns Basic auth. Explicit non-account credentials replace the
    // cached login without adding userinfo to the address bar or history.
    const xhr = new XMLHttpRequest();
    xhr.open("GET", "/healthz", true, "logout", "logout");
    xhr.setRequestHeader("Cache-Control", "no-cache");
    xhr.timeout = 8000;
    xhr.onloadend = () => {
      const target = new URL(xhr.responseURL || "about:blank");
      if (xhr.status !== 401 || target.origin !== location.origin || target.pathname !== "/healthz") {
        setState("failed");
        return;
      }
      setState("closed");
      try { localStorage.setItem(logoutKey, String(Date.now())); } catch { /* Storage disabled. */ }
    };
    xhr.send();
  }

  if (state === "open") return <App onLogout={logout} />;
  return (
    <main className="mx-auto max-w-md p-6">
      <h1 className="text-xl font-semibold">Stash</h1>
      <p className="my-4" role="status">
        {state === "closing" ? "Logging out…" : state === "failed" ?
          "Couldn’t confirm logout. Try again or close all browser windows." : "Logged out of Stash."}
      </p>
      {state === "failed" && <button onClick={logout}>Try again</button>}
      {state === "closed" && <a href="/">Log in</a>}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<Tooltip.Provider delay={400}><Session /></Tooltip.Provider>);
