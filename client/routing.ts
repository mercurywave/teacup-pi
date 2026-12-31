import React, { useEffect, useState, type MouseEvent, type ReactNode } from "react";

/**
 * Hand-rolled routing on the History API. The URL is the source of truth for which page is showing
 * and which chat, app, or file it is showing; navigation writes with `history.pushState` so the app
 * never reloads, and `popstate` restores it on back/forward. Navigation renders as real links, so
 * middle-click, ctrl-click, and copy-link keep working through the browser itself.
 */

/** The pages the app can show. */
export type Page = "chat" | "apps" | "files" | "git" | "stats" | "plugin" | "routines" | "skills" | "board" | "board-status" | "global-settings" | "bot-settings";

export interface Route {
  page: Page;
  boardStatus?: "ideas" | "staging" | "runnable" | "review" | "done";
  /** The bot every bot-scoped page belongs to, from the first path segment, when the URL names one. */
  botSlug: string | null;
  /** The chat the chat page is showing, when the URL names one. */
  chat: number | null;
  /** The app the plugin page is showing, when the URL names one. */
  plugin: string | null;
  /** Which workspace the files page shows. */
  fileScope: "agent" | "shared";
  /** The workspace-relative file the files page is previewing, when the URL names one. */
  filePath: string | null;
}

/**
 * The first segments that name an application page rather than a bot. A path starting with one of
 * these is an app-level page; anything else names a bot and continues under it.
 */
const APP_SEGMENTS = new Set(["apps", "files", "git", "plugins", "routines", "settings", "stats"]);

/**
 * Parses a pathname into a route. Bot-scoped pages lead with the bot's slug — `/<slug>`,
 * `/<slug>/settings`, `/<slug>/routines`, `/<slug>/files/...` — and the chat is a query parameter
 * (`?chat=`) so switching chats pushes a history entry without disturbing the bot's address.
 * Anything unrecognized falls back to the active bot's chat page, like a missing directory.
 */
export function parseRoute(pathname: string, search = ""): Route {
  const segments = pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const chat = numeric(new URLSearchParams(search).get("chat") ?? undefined);
  const [first, ...rest] = segments;
  if (first !== undefined && APP_SEGMENTS.has(first)) {
    switch (first) {
      case "apps":
        return { page: "apps", botSlug: null, chat: null, plugin: null, fileScope: "agent", filePath: null };
      case "files": {
        const scope = rest[0] === "shared" && new URLSearchParams(search).get("scope") !== "agent" ? "shared" : "agent";
        const path = rest.slice(scope === "shared" ? 1 : 0).join("/");
        return { page: "files", botSlug: null, chat: null, plugin: null, fileScope: scope, filePath: path || null };
      }
      case "git":
        return { page: "git", botSlug: null, chat: null, plugin: null, fileScope: "agent", filePath: null };
      case "plugins":
        return { page: "plugin", botSlug: null, chat: null, plugin: rest[0] ?? null, fileScope: "agent", filePath: null };
      case "routines":
        return { page: "routines", botSlug: null, chat: null, plugin: null, fileScope: "agent", filePath: null };
      case "settings":
        return { page: "global-settings", botSlug: null, chat: null, plugin: null, fileScope: "agent", filePath: null };
      case "stats":
        return { page: "stats", botSlug: null, chat: null, plugin: null, fileScope: "agent", filePath: null };
    }
  }
  // A bot's slug is lowercase letters, digits, and single hyphens, so it can never collide with
  // the application segments above; a numeric or malformed first segment names no bot.
  const botSlug = first !== undefined && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(first) ? first : null;
  if (botSlug === null) {
    return { page: "chat", botSlug: null, chat: null, plugin: null, fileScope: "agent", filePath: null };
  }
  // Under a bot, the section is the next segment: settings, routines, apps, or a workspace listing.
  switch (rest[0]) {
    case "settings":
      return { page: "bot-settings", botSlug, chat: null, plugin: null, fileScope: "agent", filePath: null };
    case "apps":
      return { page: "apps", botSlug, chat: null, plugin: null, fileScope: "agent", filePath: null };
    case "routines":
      return { page: "routines", botSlug, chat: null, plugin: null, fileScope: "agent", filePath: null };
    case "skills":
      return { page: "skills", botSlug, chat: null, plugin: null, fileScope: "agent", filePath: null };
    case "stats":
      return { page: "stats", botSlug, chat: null, plugin: null, fileScope: "agent", filePath: null };
    case "git":
      return { page: "git", botSlug, chat: null, plugin: null, fileScope: "agent", filePath: null };
    case "board":
      if (rest[1] && ["ideas", "staging", "runnable", "review", "done"].includes(rest[1])) {
        return { page: "board-status", botSlug, chat: null, plugin: null, fileScope: "agent", filePath: null, boardStatus: rest[1] as "ideas" | "staging" | "runnable" | "review" | "done" };
      }
      return { page: "board", botSlug, chat: null, plugin: null, fileScope: "agent", filePath: null };
    case "plugins":
      return { page: "plugin", botSlug, chat: null, plugin: rest[1] ?? null, fileScope: "agent", filePath: null };
    case "files": {
      const scope = rest[1] === "shared" && new URLSearchParams(search).get("scope") !== "agent" ? "shared" : "agent";
      const path = rest.slice(scope === "shared" ? 2 : 1).join("/");
      return { page: "files", botSlug, chat: null, plugin: null, fileScope: scope, filePath: path || null };
    }
    default:
      return { page: "chat", botSlug, chat, plugin: null, fileScope: "agent", filePath: null };
  }
}

function numeric(value: string | undefined): number | null {
  if (value === undefined || !/^\d+$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : null;
}

/** Builds the href for a route. Every segment is encoded, so file paths pass through untouched. */
export function routeHref(route: Route): string {
  switch (route.page) {
    case "apps":
      return route.botSlug ? botHref(route.botSlug, "apps") : "/apps";
    case "files": {
      const path = route.filePath ? `/${route.filePath.split("/").map(encodeURIComponent).join("/")}` : "";
      // The shared workspace outlives any bot, so it keeps its app-level address; an agent's
      // workspace lives under the bot its button was pressed for.
      if (route.fileScope === "shared") {
        return `/files/shared${path}`;
      }
      const scopeQuery = route.filePath?.split("/")[0] === "shared" ? "?scope=agent" : "";
      return route.botSlug
        ? `${botHref(route.botSlug)}/files${path}${scopeQuery}`
        : `/files${path}${scopeQuery}`;
    }
    case "git":
      return route.botSlug ? botHref(route.botSlug, "git") : "/git";
    case "plugin":
      // An app belongs to a bot when its address names one; otherwise it is application-level.
      if (route.botSlug) {
        const base = botHref(route.botSlug, "plugins");
        return route.plugin ? `${base}/${encodeURIComponent(route.plugin)}` : base;
      }
      return route.plugin ? `/plugins/${encodeURIComponent(route.plugin)}` : "/plugins";
    case "routines":
      return botHref(route.botSlug, "routines");
    case "skills":
      return botHref(route.botSlug, "skills");
    case "stats":
      return botHref(route.botSlug, "stats");
    case "board":
      return botHref(route.botSlug, "board");
    case "board-status":
      return `${botHref(route.botSlug, "board")}/${encodeURIComponent(route.boardStatus ?? "ideas")}`;
    case "global-settings":
      return "/settings";
    case "bot-settings":
      return botHref(route.botSlug, "settings");
    case "chat":
      return chatHref(route.botSlug, route.chat);
  }
}

/**
 * The address of a bot's page. Without a `section` it is the bot's chat — optionally naming one
 * chat with `?chat=`, so each conversation switch is its own history entry under the same bot.
 */
export function botHref(slug: string | null | undefined, section?: "apps" | "settings" | "routines" | "skills" | "plugins" | "board" | "stats" | "git"): string {
  const base = slug ? `/${encodeURIComponent(slug)}` : "/";
  if (section === "apps") return `${base === "/" ? "" : base}/apps`;
  if (section === "settings") return `${base === "/" ? "" : base}/settings`;
  if (section === "routines") return `${base === "/" ? "" : base}/routines`;
  if (section === "skills") return `${base === "/" ? "" : base}/skills`;
  if (section === "board") return `${base === "/" ? "" : base}/board`;
  if (section === "plugins") return `${base === "/" ? "" : base}/plugins`;
  if (section === "stats") return `${base === "/" ? "" : base}/stats`;
  if (section === "git") return `${base === "/" ? "" : base}/git`;
  return base;
}

/** The address of one chat under a bot: the bot's page with the chat id as a query parameter. */
export function chatHref(slug: string | null | undefined, chatId: number | null): string {
  const base = botHref(slug);
  return chatId === null ? base : `${base}${base.includes("?") ? "&" : "?"}chat=${chatId}`;
}

/** The route the browser is currently on, kept in step with pushState, replaceState, and popstate. */
export function useRoute(): Route {
  const [route, setRoute] = useState<Route>(() => parseRoute(location.pathname, location.search));
  useEffect(() => {
    const onPop = () => setRoute(parseRoute(location.pathname, location.search));
    // pushState and replaceState do not fire popstate, so they are wrapped to notify subscribers.
    const push = history.pushState.bind(history);
    const replace = history.replaceState.bind(history);
    history.pushState = (...args: Parameters<typeof push>) => { push(...args); onPop(); };
    history.replaceState = (...args: Parameters<typeof replace>) => { replace(...args); onPop(); };
    window.addEventListener("popstate", onPop);
    return () => {
      window.removeEventListener("popstate", onPop);
      history.pushState = push;
      history.replaceState = replace;
    };
  }, []);
  return route;
}

/**
 * Writes a route into the URL. `replace` keeps a navigation off the history stack, for the moments
 * a URL is being corrected rather than moved to — like dropping a chat id the server never had.
 */
export function navigate(pathname: string, replace = false) {
  if (pathname === location.pathname + location.search) return;
  (replace ? history.replaceState : history.pushState).call(history, null, "", pathname);
}

/**
 * A link that navigates the single-page app on left-click and lets the browser handle everything
 * else — middle-click, ctrl-click, and copy-link-address all open the href the browser already
 * knows, because the server serves the app shell for every page URL.
 */
export function NavLink({ to, className, title, ariaLabel, pressed, role, children, onClick }: {
  to: string;
  className: string;
  title?: string;
  ariaLabel?: string;
  pressed?: boolean;
  role?: React.AriaRole;
  children: ReactNode;
  onClick?: () => void;
}) {
  return React.createElement(
    "a",
    {
      href: to,
      className,
      title,
      "aria-label": ariaLabel,
      "aria-pressed": pressed,
      role,
      onClick: (event: MouseEvent<HTMLAnchorElement>) => {
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        onClick?.();
        navigate(to);
      },
    },
    children,
  );
}