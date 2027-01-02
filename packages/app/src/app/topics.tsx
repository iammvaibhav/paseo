import { useLocalSearchParams } from "expo-router";
import { HostRouteBootstrapBoundary } from "@/components/host-route-bootstrap-boundary";
import { TopicsScreen } from "@/topics/screen";

export default function TopicsRoute() {
  const { topicId } = useLocalSearchParams<{ topicId?: string }>();
  return (
    <HostRouteBootstrapBoundary>
      <TopicsScreen topicId={topicId} />
    </HostRouteBootstrapBoundary>
  );
}
