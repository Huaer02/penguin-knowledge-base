export async function apiJson<T>(route: string, method = "GET", body?: unknown): Promise<T> {
  const response = await fetch(`../api${route}`, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? {} : { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const payload = (await response.json().catch(() => null)) as {
    error?: { message?: string };
  } | null;
  if (!response.ok) {
    throw new Error(payload?.error?.message ?? `HTTP ${response.status}`);
  }
  return payload as T;
}

export async function apiUpload<T>(route: string, file: File): Promise<T> {
  const bytes = await file.arrayBuffer();
  const response = await fetch(`../api${route}?name=${encodeURIComponent(file.name)}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/octet-stream" },
    body: bytes,
  });
  const payload = (await response.json().catch(() => null)) as {
    error?: { message?: string };
  } | null;
  if (!response.ok) {
    throw new Error(payload?.error?.message ?? `HTTP ${response.status}`);
  }
  return payload as T;
}

export function formatLocator(hit: {
  locator: {
    type: string;
    headingPath?: string[];
    lineStart?: number;
    lineEnd?: number;
    symbol?: string;
    pageStart?: number;
    pageEnd?: number;
  };
  heading?: string;
}): string {
  const loc = hit.locator;
  if (loc.type === "pdf" && loc.pageStart !== undefined) {
    return loc.pageEnd && loc.pageEnd !== loc.pageStart
      ? `Page ${loc.pageStart}-${loc.pageEnd}`
      : `Page ${loc.pageStart}`;
  }
  if (loc.type === "code" && loc.lineStart !== undefined) {
    const linePart = `L${loc.lineStart}-L${loc.lineEnd ?? loc.lineStart}`;
    return loc.symbol ? `${loc.symbol} · ${linePart}` : linePart;
  }
  if (loc.headingPath && loc.headingPath.length > 0) {
    return loc.headingPath.map((h) => h.replace(/^#{1,6}\s+/, "")).join(" / ");
  }
  if (hit.heading) return hit.heading.replace(/^#{1,6}\s+/, "");
  return "";
}
