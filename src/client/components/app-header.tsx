/** @jsxImportSource react */
import { useEffect, useId, useState } from "react";
import { Link, useMatchRoute, useRouter } from "@tanstack/react-router";
import { ChevronDown, Rss } from "lucide-react";
import { Button } from "./ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";

const settingsDestinations = [
  {
    to: "/feeds",
    label: "Feeds",
    description: "Subscriptions and Feed health",
  },
  {
    to: "/summaries",
    label: "Summaries",
    description: "AI model, rules, and usage",
  },
  {
    to: "/access",
    label: "Access",
    description: "API Tokens and client setup",
  },
] as const;

/** Overview stays visible. The menu groups links to the existing management routes. */
export function AppHeader() {
  const router = useRouter();
  const matchRoute = useMatchRoute();
  const inSettings = settingsDestinations.some(
    ({ to }) => matchRoute({ to, fuzzy: true }) !== false,
  );
  const descriptionId = useId();
  const [open, setOpen] = useState(false);

  // Settings lives across routes, including changes made with browser Back.
  useEffect(
    () =>
      router.subscribe("onBeforeNavigate", ({ hrefChanged }) => {
        if (hrefChanged) {
          setOpen(false);
        }
      }),
    [router],
  );

  return (
    <header className="border-b bg-card">
      <div className="dashboard-container flex min-h-14 flex-wrap items-center gap-x-2 py-2 sm:gap-x-6">
        <div className="inline-flex items-center gap-2 whitespace-nowrap text-sm font-bold tracking-tight sm:text-base">
          <span className="inline-flex size-6 items-center justify-center rounded-md bg-primary text-primary-foreground sm:size-7 sm:rounded-lg">
            <Rss aria-hidden="true" className="size-4" />
          </span>
          My GReader
        </div>
        <nav aria-label="Dashboard" className="flex flex-1 items-center gap-1">
          <Button asChild variant="ghost" size="sm" className="px-1.5 sm:px-3">
            <Link
              to="/reader"
              className="aria-[current=page]:font-semibold aria-[current=page]:text-primary"
            >
              Reader
            </Link>
          </Button>
          <Button asChild variant="ghost" size="sm" className="px-1.5 sm:px-3">
            <Link
              to="/overview"
              activeOptions={{ exact: true }}
              className="aria-[current=page]:font-semibold aria-[current=page]:text-primary"
            >
              Overview
            </Link>
          </Button>
          <DropdownMenu modal={false} open={open} onOpenChange={setOpen}>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                data-active={inSettings || undefined}
                className="ml-auto gap-1 has-[>svg]:px-1.5 data-active:text-primary data-[state=open]:bg-accent sm:gap-1.5 sm:has-[>svg]:px-2.5"
              >
                Settings
                <ChevronDown aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>
            {/* Unmount on close so the old dismiss layer cannot catch a quick reopen. */}
            <DropdownMenuContent
              align="end"
              collisionPadding={16}
              className="max-h-(--radix-dropdown-menu-content-available-height) w-60 max-w-(--radix-dropdown-menu-content-available-width) overflow-auto animate-none!"
            >
              {settingsDestinations.map(({ to, label, description }) => {
                const id = `${descriptionId}-${label}`;

                return (
                  <DropdownMenuItem
                    key={to}
                    asChild
                    className="block cursor-pointer p-2 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-[current=page]:bg-accent"
                  >
                    <Link
                      to={to}
                      activeOptions={{ exact: to !== "/feeds" }}
                      aria-label={label}
                      aria-describedby={id}
                    >
                      <span className="block font-semibold text-primary">
                        {label}
                      </span>
                      <span
                        id={id}
                        className="block text-supporting text-muted-foreground"
                      >
                        {description}
                      </span>
                    </Link>
                  </DropdownMenuItem>
                );
              })}
            </DropdownMenuContent>
          </DropdownMenu>
        </nav>
      </div>
    </header>
  );
}
