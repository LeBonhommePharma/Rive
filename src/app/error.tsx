"use client";

import { CrashNotice } from "@/components/crash-notice";

export default function PageError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return <CrashNotice onRetry={reset} />;
}
