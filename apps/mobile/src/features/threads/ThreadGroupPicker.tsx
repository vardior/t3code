import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { threadGroups } from "@t3tools/client-runtime/state/thread-groups";
import { filterVisibleThreadListThreads } from "@t3tools/client-runtime/state/thread-list";
import { ThreadGroup } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";

import { AppText, AppTextInput } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListSection } from "../../components/ui/ListSection";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { uuidv4 } from "../../lib/uuid";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { searchThreadShellsAtom, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

const isThreadGroup = Schema.is(ThreadGroup);

export const threadGroupingEnvironmentsAtom = Atom.make((get) => {
  const enabled = new Set<EnvironmentThreadShell["environmentId"]>();
  for (const [id, config] of get(environmentServerConfigsAtom)) {
    if (
      config.environment.capabilities.threadGroups &&
      get(serverEnvironment.threadGroupsEnabledAtom(id))
    ) {
      enabled.add(id);
    }
  }
  return enabled;
});

export function ThreadGroupPicker({
  threads,
  onClose,
  onComplete,
}: {
  readonly threads: readonly EnvironmentThreadShell[];
  readonly onClose: () => void;
  readonly onComplete: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const shells = useAtomValue(searchThreadShellsAtom);
  const setGroup = useAtomCommand(threadEnvironment.setGroup, { reportFailure: false });
  const [name, setName] = useState("");
  const [remaining, setRemaining] = useState(threads);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const applying = useRef(false);
  const createdGroup = useRef<ThreadGroup>(null);
  const groups = Array.from(
    threadGroups(filterVisibleThreadListThreads(shells)).values(),
    (members) => members[0]!.group!,
  ).sort((a, b) => a.name.localeCompare(b.name));
  const nameInput = name.trim();
  const matchingGroup = groups.find(
    (group) => group.name.toLowerCase() === nameInput.toLowerCase(),
  );
  const canCreate = !matchingGroup && isThreadGroup({ id: "new", name: nameInput });
  const includesGrouped = remaining.some((thread) => thread.group != null);
  const canJoin = (group: ThreadGroup) => remaining.some((thread) => thread.group?.id !== group.id);
  const visibleGroups = groups.filter(
    (group) => canJoin(group) && group.name.toLowerCase().includes(nameInput.toLowerCase()),
  );

  async function apply(group: ThreadGroup | null) {
    if (applying.current) return;
    applying.current = true;
    setBusy(true);
    setError(null);
    const changed = remaining.filter((thread) => thread.group?.id !== group?.id);
    const results = await Promise.all(
      changed.map(async (thread) => ({
        thread,
        result: await setGroup({
          environmentId: thread.environmentId,
          input: { threadId: thread.id, group, expectedGroup: thread.group ?? null },
        }),
      })),
    );
    const failures = results.flatMap(({ thread, result }) =>
      result._tag === "Failure" ? [{ thread, cause: result.cause }] : [],
    );
    applying.current = false;
    setBusy(false);
    const first = failures[0];
    if (!first) {
      onComplete();
      return;
    }
    setRemaining(failures.map(({ thread }) => thread));
    setError(
      errorDisplayMessage(Cause.squash(first.cause), m) ?? gt`Some threads could not be updated`,
    );
  }

  function addByName() {
    if (!canCreate) return;
    const previous = createdGroup.current;
    const group = previous?.name === nameInput ? previous : { id: uuidv4(), name: nameInput };
    createdGroup.current = group;
    void apply(group);
  }

  return (
    <Sheet
      title={includesGrouped ? gt`Move to group` : gt`Add to group`}
      onClose={onClose}
      dismissDisabled={busy}
    >
      <SheetScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingHorizontal: 20, paddingTop: 12, gap: 16 }}
      >
        <AppTextInput
          accessibilityLabel={gt`Group name`}
          placeholder={gt`Group name`}
          value={name}
          maxLength={80}
          editable={!busy}
          onChangeText={setName}
        />
        {error !== null ? <AppText accessibilityRole="alert">{error}</AppText> : null}
        {visibleGroups.length > 0 ? (
          <ListSection>
            {visibleGroups.map((group) => (
              <ListActionRow
                key={group.id}
                label={group.name}
                icon="folder"
                disabled={busy}
                onPress={() => void apply(group)}
              />
            ))}
          </ListSection>
        ) : null}
        {canCreate || includesGrouped ? (
          <ListSection>
            {canCreate ? (
              <ListActionRow
                label={gt`Create group`}
                icon="folder.badge.plus"
                disabled={busy}
                onPress={addByName}
              />
            ) : null}
            {includesGrouped ? (
              <ListActionRow
                label={gt`Remove from group`}
                icon="minus"
                disabled={busy}
                onPress={() => void apply(null)}
              />
            ) : null}
          </ListSection>
        ) : null}
      </SheetScrollView>
    </Sheet>
  );
}
