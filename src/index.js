import { Container, getContainer } from "@cloudflare/containers";

// Proxies every request to the single running AI_IND FastAPI container instance.
// The app is a shared backend (SQLite paper-trade journal), not per-user, so all
// requests are routed to the same container rather than one per session/visitor.
export class AppContainer extends Container {
  defaultPort = 8000;
  sleepAfter = "30m";
}

export default {
  async fetch(request, env) {
    const container = getContainer(env.APP_CONTAINER);
    return container.fetch(request);
  },
};
