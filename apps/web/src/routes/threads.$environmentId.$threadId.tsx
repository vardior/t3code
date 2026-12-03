import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Navigate, createFileRoute, redirect } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";

import { resolveThreadDestination } from "../components/bots/botNavigation";
import { useEnvironment } from "../state/environments";
import { environmentUnreachableAtom } from "../state/presentation";
import { serverEnvironment } from "../state/server";

// A copied thread link. On the hosted app its chooser shows first; this opens the thread after it.
export const Route = createFileRoute("/threads/$environmentId/$threadId")({
  beforeLoad: ({ params, location, context: { authGateState } }) => {
    if (
      location.searchStr ||
      (authGateState.status !== "authenticated" && authGateState.status !== "hosted-static")
    ) {
      throw redirect({ to: "/$environmentId/$threadId", params, search: true, replace: true });
    }
  },
  component: function ThreadLinkRedirect() {
    const params = Route.useParams();
    const environmentId = EnvironmentId.make(params.environmentId);
    const environment = useEnvironment(environmentId);
    const unreachable = useAtomValue(environmentUnreachableAtom(environmentId));
    const result = useAtomValue(serverEnvironment.bots.list({ environmentId, input: {} }));
    const bots = Option.getOrNull(AsyncResult.value(result))?.bots;
    const phase = environment?.connection.phase;
    if (
      bots === undefined &&
      AsyncResult.isInitial(result) &&
      !unreachable &&
      phase !== "offline" &&
      phase !== "reconnecting" &&
      phase !== "error" &&
      phase !== "unsupported"
    ) {
      return null;
    }
    const destination = resolveThreadDestination(
      scopeThreadRef(environmentId, ThreadId.make(params.threadId)),
      bots?.map((bot) => ({ environmentId, bot })) ?? [],
    );
    return <Navigate {...destination} replace />;
  },
});
