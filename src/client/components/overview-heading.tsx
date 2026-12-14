/** @jsxImportSource react */
import { useEffect, useState } from "react";
import type { CycleData } from "../../shared/dashboard-api";
import { formatTime } from "../lib/time";
import { SyncButton } from "./sync-button";

const scenes = {
  daybreak: {
    sky: ["#807ee0", "#f8b5ae", "#ffdaa4"],
    ridges: ["#d492aa", "#a77abc", "#7867b8", "#4b4998", "#282d69"],
    veil: "#27275e",
    halo: "#ffda91",
    disc: "#fff5cd",
    x: 529,
    y: 79,
  },
  midday: {
    sky: ["#75b2f6", "#bce1ff", "#f1f4e6"],
    ridges: ["#9abce2", "#779bd9", "#527dc3", "#355ca1", "#203d7c"],
    veil: "#173970",
    halo: "#fffed7",
    disc: "#fffef1",
    x: 570,
    y: 51,
  },
  nightfall: {
    sky: ["#121638", "#343c84", "#b48bd5"],
    ridges: ["#7666b0", "#584e9d", "#3b3d83", "#292d61", "#181d44"],
    veil: "#12162f",
    halo: "#adb9ff",
    disc: "#f3f5ff",
    x: 544,
    y: 53,
  },
};

/** The browser clock controls only the landscape, date, and relative time. */
function useLocalTime() {
  const [now, setNow] = useState(() => new Date());

  useEffect(() => {
    let timer: number;
    // Align to the next minute rather than the minute the page opened.
    function update() {
      window.clearTimeout(timer);
      const current = new Date();
      setNow(current);
      timer = window.setTimeout(update, 60_000 - (current.getTime() % 60_000));
    }
    update();
    document.addEventListener("visibilitychange", update);
    window.addEventListener("pageshow", update);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", update);
      window.removeEventListener("pageshow", update);
    };
  }, []);

  return now;
}

/** Reuse the ridge silhouettes and fir clusters across all three skies. */
function Landscape({ scene }: { scene: keyof typeof scenes }) {
  const { sky, ridges, halo, disc, x, y } = scenes[scene];
  const night = scene === "nightfall";
  return (
    <svg
      aria-hidden="true"
      data-scene={scene}
      viewBox="0 0 710 166"
      preserveAspectRatio="xMaxYMid slice"
      className="absolute top-0 right-0 -z-20 h-full max-h-35 w-full max-sm:-right-20 max-sm:w-[130%] sm:max-h-40"
    >
      <defs>
        <linearGradient id="sky" x2="0" y2="1">
          <stop stopColor={sky[0]} />
          <stop offset=".46" stopColor={sky[1]} />
          <stop offset=".77" stopColor={sky[2]} />
        </linearGradient>
        <radialGradient id="glow">
          <stop stopColor={halo} stopOpacity=".9" />
          <stop offset="1" stopColor={halo} stopOpacity="0" />
        </radialGradient>
        <path
          id="fir"
          d="M0 0L-2 7L-1 6L-3 11L-1.5 10L-4 16L-2 15L-5 21H5L2 15L4 16L1.5 10L3 11L1 6L2 7Z"
        />
        <g id="grove">
          <use href="#fir" transform="translate(0 7) scale(.75)" />
          <use href="#fir" transform="translate(6 3) scale(.95)" />
          <use href="#fir" transform="translate(12 9) scale(.62)" />
          <use href="#fir" transform="translate(17 5) scale(.84)" />
          <use href="#fir" transform="translate(24 0) scale(1.1)" />
          <use href="#fir" transform="translate(30 9) scale(.65)" />
        </g>
      </defs>
      <path fill="url(#sky)" d="M0 0H710V166H0Z" />
      {night && (
        <path
          stroke="white"
          strokeLinecap="round"
          strokeWidth="1.5"
          opacity=".7"
          d="M302 43h.1M329 55h.1M351 36h.1M367 19h.1M397 57h.1M414 33h.1M446 45h.1M472 69h.1M482 18h.1M495 31h.1M500 82h.1M568 22h.1M584 61h.1M601 32h.1M617 19h.1M628 52h.1M650 27h.1M678 40h.1M705 26h.1"
        />
      )}
      <ellipse
        cx={x}
        cy={y}
        rx="176"
        ry="112"
        fill="url(#glow)"
        opacity={night ? 0.35 : 1}
      />
      <circle cx={x} cy={y} r={scene === "daybreak" ? 27 : 23} fill={disc} />
      {!night && (
        <>
          <path
            fill="white"
            opacity=".19"
            d="M325 54q52-3 64-8q22-8 45 2q24 1 37 6Z M564 41q27-3 37-7q19-7 32 1q20-3 40 6Z M400 72q37-6 58-3l40 3Z"
          />
          <path
            className="max-sm:hidden"
            fill="none"
            stroke="#443d79"
            strokeWidth="1.4"
            strokeLinecap="round"
            d="M412 43q5-2 9 3q2-6 8-7M438 33q4 0 6 3q1-4 6-5M440 51q3-1 6 2q1-3 5-4"
          />
        </>
      )}
      <path
        fill={ridges[0]}
        d="M0 95L221 85 240 87 266 76 296 58 315 68 326 71 344 77 355 85 372 81 391 72 416 68 455 85 472 96 500 93 519 99 532 101 544 93 572 89 600 77 612 78 632 73 648 65 665 70 676 75 692 77 710 79V166H0Z"
      />
      <path
        fill={ridges[1]}
        d="M0 117L295 88 308 88 335 77 356 75 367 82 376 81 400 92 412 99 438 98 471 105 480 102 512 112 532 113 557 104 572 100 580 93 600 88 632 89 648 88 672 80 710 62V166H0Z"
      />
      <path
        fill={ridges[2]}
        d="M0 129L253 95 295 78 320 90 335 95 356 107 372 105 410 112 448 119 476 122 505 123 536 115 548 116 569 112 580 107 604 105 640 87 655 86 682 88 710 94V166H0Z"
      />
      <g fill={ridges[3]}>
        <path d="M0 137L259 110 302 117 330 121 356 130 368 129 400 140 428 137 455 136 485 132 510 128 536 123 560 120 581 112 605 110 621 105 640 102 664 96 676 87 710 77V166H0Z" />
        <use href="#grove" transform="translate(580 104) scale(.37)" />
        <use href="#grove" transform="translate(601 101) scale(.35)" />
        <use href="#grove" transform="translate(630 95) scale(.45)" />
        <use href="#grove" transform="translate(644 92) scale(.45)" />
        <use href="#grove" transform="translate(659 81) scale(.65)" />
        <use href="#grove" transform="translate(679 74) scale(.52)" />
        <use href="#grove" transform="translate(695 69) scale(.5)" />
      </g>
      <g fill={ridges[4]}>
        <path d="M0 154L246 131 296 150 326 141 363 138 401 150 428 153 460 161 480 163 514 156 544 154 577 140 608 131 640 127 677 117 710 113V166H0Z" />
        <use href="#grove" transform="translate(343 129) scale(.5)" />
        <use href="#grove" transform="translate(360 128) scale(.6)" />
        <use href="#grove" transform="translate(405 141) scale(.6)" />
        <use href="#grove" transform="translate(453 150) scale(.6)" />
        <use href="#grove" transform="translate(535 143) scale(.55)" />
        <use href="#grove" transform="translate(551 137) scale(.6)" />
        <use href="#grove" transform="translate(572 129) scale(.6)" />
        <use href="#grove" transform="translate(592 122) scale(.7)" />
        <use href="#grove" transform="translate(614 107) scale(1.1)" />
        <use href="#grove" transform="translate(648 96) scale(1.3)" />
        <use href="#grove" transform="translate(670 83) scale(1.6)" />
      </g>
    </svg>
  );
}

/** Keep the most recent Cycle Run visible even with Feed health collapsed. */
function pollingStatus(cycle: CycleData) {
  switch (cycle.state) {
    case "running":
      return "Sync in progress";
    case "completed":
      return `Synced ${formatTime(cycle.ranAt)}`;
    case "empty":
      return `Nothing to check ${formatTime(cycle.ranAt)}`;
    case "unknown":
      return `Last poll ${formatTime(cycle.ranAt)}`;
    default:
      return "No polling activity yet";
  }
}

/** Overview alone uses an illustrated heading. All controls remain real HTML. */
export function OverviewHeading({ cycle }: { cycle: CycleData }) {
  const now = useLocalTime();
  const hour = now.getHours();
  const scene =
    hour < 5 || hour >= 18 ? "nightfall" : hour < 11 ? "daybreak" : "midday";
  const { veil, ridges } = scenes[scene];
  return (
    <div
      className="relative isolate overflow-hidden rounded-2xl p-4 text-supporting text-white sm:p-6"
      style={{ backgroundColor: ridges[4] }}
    >
      {/* Extend the foreground below the SVG when Sync adds a message. */}
      <Landscape scene={scene} />
      <div
        aria-hidden="true"
        className="absolute inset-0 -z-10"
        style={{
          background: `linear-gradient(90deg, ${veil}, ${veil}e6 10rem, transparent max(62%, 15rem))`,
        }}
      />
      <div
        aria-hidden="true"
        className="absolute inset-0 -z-10 bg-linear-to-b from-transparent from-[4.5rem] via-[#12143c]/60 via-[6.5rem] to-[#12143c]/75 lg:hidden"
      />
      <p>
        {now.toLocaleDateString("en-US", {
          weekday: "long",
          month: "long",
          day: "numeric",
        })}
      </p>
      <h1 className="mb-4 text-page-title font-bold tracking-tight sm:text-4xl">
        Overview
      </h1>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <SyncButton inBanner />
        <span>{pollingStatus(cycle)}</span>
      </div>
    </div>
  );
}
