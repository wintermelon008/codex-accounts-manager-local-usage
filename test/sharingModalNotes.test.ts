import type { ComponentChildren, VNode } from "preact";
import { beforeEach, expect, it, vi } from "vitest";
import type { DashboardSharingPeerViewModel } from "../src/domain/dashboard/types";

const hooks = vi.hoisted(() => {
  const values: unknown[] = [];
  const dependencies = new Map<number, readonly unknown[]>();
  let effects: (() => void)[] = [];
  let cursor = 0;
  return {
    reset() {
      values.length = 0;
      dependencies.clear();
    },
    beginRender() {
      cursor = 0;
      effects = [];
    },
    flushEffects() {
      effects.forEach((effect) => effect());
    },
    useState<T>(initial: T): [T, (next: T | ((value: T) => T)) => void] {
      const slot = cursor++;
      if (!(slot in values)) values[slot] = initial;
      return [values[slot] as T, (next) => {
        values[slot] = typeof next === "function" ? (next as (value: T) => T)(values[slot] as T) : next;
      }];
    },
    useEffect(effect: () => void, deps: readonly unknown[]) {
      const slot = cursor++;
      const previous = dependencies.get(slot);
      if (previous && deps.length === previous.length && deps.every((item, i) => Object.is(item, previous[i]))) return;
      dependencies.set(slot, deps);
      effects.push(effect);
    }
  };
});

vi.mock("preact/hooks", () => ({ useState: hooks.useState, useEffect: hooks.useEffect }));

import { SharingModal } from "../webview-src/dashboard/sharingModal";

function findNodes(node: ComponentChildren, test: (node: VNode) => boolean): VNode[] {
  if (Array.isArray(node)) return node.flatMap((child) => findNodes(child, test));
  if (!node || typeof node !== "object" || !("props" in node)) return [];
  return [...(test(node) ? [node] : []), ...findNodes(node.props.children, test)];
}

const onAction = vi.fn();

function renderNotes(notes: string[]) {
  const peers: DashboardSharingPeerViewModel[] = notes.map((note, i) => ({
    userId: `peer-${i}`, displayName: `Peer ${i}`, relationship: "trusted", note
  }));
  function draw() {
    hooks.beginRender();
    return SharingModal({ open: true, lang: "zh", accountIds: [], pending: false, onAction, onClose: vi.fn(),
      sharing: { userId: "local", displayName: "Local", peers, relayConfigured: false, pendingRequests: [] }
    });
  }
  draw();
  hooks.flushEffects();
  return findNodes(draw(), (node) => node.props.class === "sharing-peer-row").map((row) => {
    const label = findNodes(row, (node) => node.type === "strong")[0]!.props.children;
    const input = findNodes(row, (node) => node.type === "input")[0]!.props as {
      value: string;
      onInput: (event: { currentTarget: { value: string } }) => void;
    };
    const save = findNodes(row, (node) => node.type === "button" && node.props.children === "保存")[0]!.props as {
      onClick: () => void;
    };
    return { label, value: input.value, edit: (value: string) => input.onInput({ currentTarget: { value } }), save: save.onClick };
  });
}

beforeEach(() => {
  hooks.reset();
  onAction.mockClear();
});

it.each([undefined, "direct"] as const)("cancels only the selected %s upgrade wait", (transport) => {
  hooks.beginRender();
  const modal = SharingModal({
    open: true, lang: "zh", accountIds: [], pending: false, onAction, onClose: vi.fn(),
    sharing: {
      userId: "local", displayName: "Local", relayConfigured: true, pendingRequests: [],
      peers: [{ userId: "peer", displayName: "Peer", relationship: "trusted", direct: true }],
      credentialSyncs: [{
        syncId: "waiting", transport, role: "primary", state: "awaitingUpgrade",
        peerUserId: "peer", accountIds: ["account", "next"], version: 42
      }]
    }
  });
  const status = findNodes(modal, (node) => node.props.class === "sharing-peer-state")[0]!;
  expect(String(status.props.children)).toContain("自动恢复");
  expect(String(status.props.children)).not.toContain("版本 42");
  const row = findNodes(modal, (node) => node.props.class === "sharing-peer-row")[0]!;
  const controls = findNodes(row, (node) => node.type === "button");
  expect(controls).toHaveLength(1);
  expect(controls[0]!.props.children).toBe("取消自动恢复");
  (controls[0]!.props as { onClick: () => void }).onClick();
  expect(onAction).toHaveBeenCalledExactlyOnceWith("returnSharedAccount", "account", { sharingSyncId: "waiting" });
});

it("keeps an edited note across peer snapshots while refreshing untouched notes", () => {
  renderNotes(["old U280", "old Vserver"])[0]!.edit("typing a name");
  const fields = renderNotes(["old U280", "updated Vserver"]);
  expect(fields.map((field) => field.value)).toEqual(["typing a name", "updated Vserver"]);
  expect(fields.map((field) => field.label)).toEqual(["old U280", "updated Vserver"]);
  fields[0]!.edit("");
  expect(renderNotes(["old U280", "updated Vserver"])[0]!.value).toBe("");
});

it("keeps a draft until the save is reflected in the snapshot", () => {
  renderNotes(["old note"])[0]!.edit("  new name  ");
  renderNotes(["old note"])[0]!.save();
  expect(onAction).toHaveBeenCalledWith("manageSharing", undefined, {
    sharingOperation: "setPeerNote", sharingUserId: "peer-0", sharingNote: "  new name  "
  });
  expect(renderNotes(["old note"])[0]!.value).toBe("  new name  ");
  expect(renderNotes(["new name"])[0]).toMatchObject({ label: "new name", value: "new name" });
  expect(renderNotes(["later update"])[0]!.value).toBe("later update");
  expect(renderNotes([""])[0]!.label).toBe("Peer 0");
});

it("preserves newer typing when an older save finally arrives", () => {
  renderNotes(["original"])[0]!.edit("first save");
  renderNotes(["original"])[0]!.save();
  renderNotes(["original"])[0]!.edit("next draft");
  expect(renderNotes(["first save"])[0]!.value).toBe("next draft");
});
