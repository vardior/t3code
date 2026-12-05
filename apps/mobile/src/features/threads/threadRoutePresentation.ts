import type { ReactNode } from "react";

import type { ThreadFeedEntry } from "@t3tools/client-runtime/work-log/thread-feed";

export interface ThreadRoutePresentation {
  readonly header: ReactNode;
  readonly feed: (entries: ReadonlyArray<ThreadFeedEntry>) => ReadonlyArray<ThreadFeedEntry>;
  readonly workingLabel: string | null;
}
