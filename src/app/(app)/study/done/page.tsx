"use client";
import { Suspense } from "react";
import AppShell from "@/components/AppShell";
import StudySummary from "@/components/StudySummary";

export default function DonePage() {
  return (
    <AppShell nav="study" hideHeader tabbar={false}>
      <Suspense>
        <StudySummary />
      </Suspense>
    </AppShell>
  );
}
