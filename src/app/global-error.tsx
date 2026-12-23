"use client";

import { CrashNotice } from "@/components/crash-notice";
import "./globals.css";

/** Replaces the root layout when it fails, so it brings its own document, and a system font instead of the layout's. */
export default function GlobalError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <html lang="fr">
      <body style={{ fontFamily: "ui-sans-serif, system-ui, sans-serif" }}>
        <title>Rive</title>
        <CrashNotice onRetry={reset} />
      </body>
    </html>
  );
}
