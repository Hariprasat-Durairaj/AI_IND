async function sameText(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([a, b].map((s) => crypto.subtle.digest("SHA-256", enc.encode(s))));
  return crypto.subtle.timingSafeEqual(x, y);
}

export async function isAuthorized(request: Request, username: string, password: string): Promise<boolean> {
  const header = request.headers.get("Authorization") ?? "";
  if (!/^basic /i.test(header)) return false;
  let decoded: string;
  try {
    decoded = new TextDecoder().decode(Uint8Array.from(atob(header.slice(6)), (c) => c.charCodeAt(0)));
  } catch {
    return false;
  }
  const split = decoded.indexOf(":");
  if (split < 0) return false;
  const [userOk, passOk] = await Promise.all([
    sameText(decoded.slice(0, split), username),
    sameText(decoded.slice(split + 1), password),
  ]);
  return userOk && passOk;
}
