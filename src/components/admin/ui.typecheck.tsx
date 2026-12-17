// Compile-time test (run by `tsc --noEmit` and `next build`, imported by nothing): the other admin tabs
// only accept a Period, and a custom choice (Traffic) must bring its options and query parameter with it.
import type { ComponentProps } from "react";
import type { AdminShell } from "./ui";

type Props = ComponentProps<typeof AdminShell>;

export const periodTab = { tab: "costs", title: "x", period: "7d", children: null } satisfies Props;
export const noPeriod = { tab: "users", title: "x", children: null } satisfies Props;
export const customChoice = {
  tab: "traffic", title: "x", period: "today", periods: [{ value: "today", label: "Today" }], param: "range", children: null,
} satisfies Props;

// @ts-expect-error "bogus" is not a Period
export const badPeriod = { tab: "costs", title: "x", period: "bogus", children: null } satisfies Props;
// @ts-expect-error a custom period list needs its query parameter
export const noParam = { tab: "traffic", title: "x", period: "today", periods: [{ value: "today", label: "Today" }], children: null } satisfies Props;
