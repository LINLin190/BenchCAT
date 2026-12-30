import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { CellEdit } from "./ValueEditor";
import type { PdoSelection } from "./PdoAssignment";
import type { PdoEntry } from "./types";

type View = {
  category: number; search: string; watchSearch?: string; expanded: Set<number>; collapsed: Set<number>;
  selected?: string; scrollTop: number; reveal?: boolean; assignment?: Partial<PdoSelection>;
};
export type ViewMemory = Map<string, View>;
export type DataNavigation = {
  memory: ViewMemory;
  onJump: (id: string, parent?: number) => void;
};
export const pdoId = (entry: PdoEntry) =>
  [entry.direction, entry.pdo_index, entry.index, entry.subindex, entry.bit_offset].join(":");

export function submitOnEnter(event: ReactKeyboardEvent, submit: () => void) {
  if (event.key !== "Enter" || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
  event.preventDefault();
  if (!event.repeat) submit();
}

export function matchesIndex(index: number, query: string) {
  const prefix = query.replace(/^0?x/, "");
  return /^[0-9a-f]+$/.test(prefix) && index.toString(16).padStart(4, "0").startsWith(prefix);
}

export function matchesEntry(index: number, subindex: number, name: string, type: string, query: string) {
  if (!query || name.toLowerCase().includes(query) || type.toLowerCase().includes(query)) return true;
  const [address, sub, ...rest] = query.split(":");
  if (!matchesIndex(index, address) || rest.length) return false;
  if (sub === undefined) return true;
  const prefix = sub.replace(/^0?x/, "");
  const hex = subindex.toString(16);
  return prefix !== "" && (hex.startsWith(prefix) || hex.padStart(2, "0").startsWith(prefix));
}

export function jumpView(saved: View | undefined, selected: string, parent?: number): View {
  const expanded = new Set(saved?.expanded);
  if (parent !== undefined) expanded.add(parent);
  return { category: 0, search: "", watchSearch: saved?.watchSearch, assignment: saved?.assignment, expanded, collapsed: new Set(), selected, scrollTop: 0, reveal: true };
}

export function useDataView(memory: ViewMemory, key: string, ready: boolean) {
  const [view, setView] = useState<View>(() => memory.get(key) ?? {
    category: 0, search: "", expanded: new Set(), collapsed: new Set(), scrollTop: 0,
  });
  const [edit, setEdit] = useState<CellEdit>();
  // Details restored from the last visit appear without replaying the slide.
  const [animate, setAnimate] = useState(!view.selected);
  const list = useRef<HTMLDivElement>(null);
  const scrollTop = useRef(view.scrollTop);
  const restored = useRef(false);
  const returnFocus = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    const node = list.current;
    if (!node || !ready) return;
    if (returnFocus.current) {
      const row = node.querySelector<HTMLElement>(`[data-entry="${returnFocus.current}"]`);
      row?.focus({ preventScroll: true });
      row?.scrollIntoView({ block: "nearest" });
      returnFocus.current = undefined;
    } else if (view.reveal) {
      node.querySelector<HTMLElement>('[data-selected="true"]')?.scrollIntoView({ block: "nearest" });
      setView(current => ({ ...current, reveal: false }));
    } else if (!restored.current) node.scrollTop = scrollTop.current;
    restored.current = true;
    const save = () => { scrollTop.current = node.scrollTop; };
    save();
    node.addEventListener("scroll", save);
    return () => node.removeEventListener("scroll", save);
  }, [ready, view.reveal, view.selected]);
  useLayoutEffect(() => {
    memory.set(key, view);
    return () => {
      if (memory.get(key) === view) memory.set(key, { ...view, scrollTop: scrollTop.current });
    };
  }, [key, memory, view]);

  const select = (selected?: string) => {
    if (edit?.writing || selected === view.selected) return;
    if (!selected) returnFocus.current = view.selected;
    setEdit(undefined);
    setAnimate(true);
    setView(current => ({ ...current, selected }));
  };
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || edit?.writing) return;
      if (edit) setEdit(undefined);
      else select();
    };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [edit, view.selected]);

  return { view, setView, list, edit, setEdit, select, animate };
}
