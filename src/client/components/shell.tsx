/** @jsxImportSource react */
import { Outlet } from "@tanstack/react-router";
import { AppHeader } from "./app-header";

/** The header and routed dashboard pages share a content width and gutters. */
export function Shell() {
  return (
    <div className="min-h-screen bg-background">
      <AppHeader />
      <main className="dashboard-container py-6 sm:py-8">
        <Outlet />
      </main>
      <footer className="dashboard-container pb-4 text-right text-supporting">
        <a
          href="/auth/logout"
          className="text-muted-foreground underline-offset-4 hover:underline"
        >
          Sign out
        </a>
      </footer>
    </div>
  );
}
