import { HostRouteBootstrapBoundary } from "@/components/host-route-bootstrap-boundary";
import { SessionsScreen } from "@/screens/sessions-screen";

// Upstream removed its History page and redirects this route. The fork keeps the page: it holds the
// transcript search and History Ask. See docs/history-ask.md.
export default function SessionsRoute() {
  return (
    <HostRouteBootstrapBoundary>
      <SessionsScreen />
    </HostRouteBootstrapBoundary>
  );
}
