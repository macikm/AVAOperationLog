import React, { useState, useMemo, useCallback } from "react";
import { ArrowUp, ArrowDown, ArrowUpDown } from "lucide-react";

export type SortDirection = "asc" | "desc";

export interface SortConfig<K extends string = string> {
  key: K | null;
  direction: SortDirection;
}

export type SortValue = string | number | boolean | null | undefined;

function isEmptySortValue(v: SortValue): boolean {
  return v === null || v === undefined || v === "" || v === "-";
}

export function compareSortValues(a: SortValue, b: SortValue, direction: SortDirection): number {
  const aEmpty = isEmptySortValue(a);
  const bEmpty = isEmptySortValue(b);
  if (aEmpty && bEmpty) return 0;
  // Always keep empty/null values at the bottom regardless of sort direction
  if (aEmpty) return 1;
  if (bEmpty) return -1;

  let cmp = 0;
  if (typeof a === "number" && typeof b === "number") {
    cmp = a - b;
  } else if (typeof a === "boolean" && typeof b === "boolean") {
    cmp = a === b ? 0 : a ? 1 : -1;
  } else {
    cmp = String(a).localeCompare(String(b), "cs", { numeric: true, sensitivity: "base" });
  }

  return direction === "asc" ? cmp : -cmp;
}

export function toTimestamp(val: any): number | null {
  if (!val) return null;
  const ts = new Date(val).getTime();
  return Number.isNaN(ts) ? null : ts;
}

export function useTableSort<T, K extends string>(
  items: T[],
  accessors: Record<K, (item: T) => SortValue>,
  initialSort?: SortConfig<K>
) {
  const [sortConfig, setSortConfig] = useState<SortConfig<K>>(
    initialSort || { key: null, direction: "asc" }
  );

  const requestSort = useCallback((key: K) => {
    setSortConfig((prev) => {
      if (prev.key === key) {
        return { key, direction: prev.direction === "asc" ? "desc" : "asc" };
      }
      return { key, direction: "asc" };
    });
  }, []);

  const clearSort = useCallback(() => {
    setSortConfig({ key: null, direction: "asc" });
  }, []);

  const sortedItems = useMemo(() => {
    if (!sortConfig.key) return items;
    const getter = accessors[sortConfig.key];
    if (!getter) return items;
    return [...items].sort((a, b) => compareSortValues(getter(a), getter(b), sortConfig.direction));
  }, [items, sortConfig, accessors]);

  return {
    sortedItems,
    sortConfig,
    requestSort,
    setSortConfig,
    clearSort,
  };
}

interface SortableThProps<K extends string = string> {
  sortKey: K;
  sortConfig: SortConfig<K>;
  onSort: (key: K) => void;
  children: React.ReactNode;
  className?: string;
  align?: "left" | "center" | "right";
  title?: string;
}

export function SortableTh<K extends string = string>({
  sortKey,
  sortConfig,
  onSort,
  children,
  className = "",
  align = "left",
  title,
}: SortableThProps<K>) {
  const isActive = sortConfig.key === sortKey;
  const alignClass =
    align === "center"
      ? "justify-center"
      : align === "right"
      ? "justify-end"
      : "justify-start";

  return (
    <th className={`select-none ${className}`}>
      <button
        type="button"
        onClick={() => onSort(sortKey)}
        title={
          title ||
          (isActive
            ? sortConfig.direction === "asc"
              ? "Seřazeno vzestupně — kliknutím seřadíte sestupně"
              : "Seřazeno sestupně — kliknutím seřadíte vzestupně"
            : "Kliknutím seřadíte vzestupně")
        }
        className={`group inline-flex items-center gap-1 w-full ${alignClass} font-semibold hover:text-teal-700 dark:hover:text-teal-300 transition-colors cursor-pointer ${
          isActive ? "text-teal-700 dark:text-teal-300" : ""
        }`}
      >
        <span>{children}</span>
        {isActive ? (
          sortConfig.direction === "asc" ? (
            <ArrowUp className="w-3.5 h-3.5 text-teal-600 dark:text-teal-400 shrink-0" />
          ) : (
            <ArrowDown className="w-3.5 h-3.5 text-teal-600 dark:text-teal-400 shrink-0" />
          )
        ) : (
          <ArrowUpDown className="w-3 h-3 text-slate-400 opacity-50 group-hover:opacity-100 shrink-0" />
        )}
      </button>
    </th>
  );
}
