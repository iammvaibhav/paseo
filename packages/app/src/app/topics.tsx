import { useLocalSearchParams } from "expo-router";
import { HostRouteBootstrapBoundary } from "@/components/host-route-bootstrap-boundary";
import { TopicsScreen } from "@/topics/screen";
import { WatchesList } from "@/agent-watches/watches-list";

const watches = <WatchesList />;

export default function TopicsRoute() {
  const { topicId } = useLocalSearchParams<{ topicId?: string }>();
  return (
    <HostRouteBootstrapBoundary>
      <TopicsScreen topicId={topicId} watches={watches} />
    </HostRouteBootstrapBoundary>
  );
}
