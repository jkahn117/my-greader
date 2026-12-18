import { safeParse } from "valibot";
import type { GenericSchema } from "valibot";

const loopbackFetch = globalThis.fetch;
const prefix = "/api/greader.php/";

/** Checks the wire response without including response bodies or headers in errors. */
async function request(
  url: URL,
  init: RequestInit,
  step: string,
  mediaType: string,
) {
  let response: Response;
  try {
    response = await loopbackFetch(url, {
      ...init,
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    throw new Error(`${step}: loopback HTTP request failed`);
  }
  const status = response.status;
  const type = response.headers
    .get("content-type")
    ?.split(";", 1)[0]
    ?.trim()
    .toLowerCase();
  if (status !== 200 || type !== mediaType) {
    await response.body?.cancel();
    if (status !== 200) {
      throw new Error(`${step}: expected HTTP 200, got ${status}`);
    }
    throw new Error(`${step}: expected a ${mediaType} response`);
  }
  return response;
}

type ReaderOptions = { form?: URLSearchParams };

/** Exchanges the fixture credentials for a Reader session scoped to the local HTTP origin. */
export async function loginReader(
  url: URL,
  credentials: { email: string; token: string },
) {
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") {
    throw new Error("Reader API tests require a loopback HTTP server");
  }
  const login = await request(
    new URL(`${prefix}accounts/ClientLogin`, url),
    {
      method: "POST",
      body: new URLSearchParams({
        Email: credentials.email,
        Passwd: credentials.token,
        service: "reader",
      }),
    },
    "ClientLogin",
    "text/plain",
  );
  const lines = (await login.text())
    .split(/\r?\n/)
    .filter((line) => line.startsWith("Auth="));
  const auth = lines[0]?.slice("Auth=".length);
  if (lines.length !== 1 || !auth || !/^[!-~]+$/.test(auth)) {
    throw new Error("ClientLogin: expected one valid Auth field");
  }

  /** Resolves a Reader endpoint within the prefix and uses only the returned Auth value. */
  function readerRequest(
    endpoint: string,
    { form }: ReaderOptions,
    mediaType: string,
  ) {
    const readerPath = `${prefix}reader/api/0/`;
    const target = new URL(readerPath + endpoint, url);
    if (!target.pathname.startsWith(readerPath)) {
      throw new Error("Invalid Reader endpoint");
    }
    return request(
      target,
      {
        method: form ? "POST" : "GET",
        body: form,
        headers: { Authorization: `GoogleLogin auth=${auth}` },
      },
      target.pathname,
      mediaType,
    );
  }

  return {
    /** Validates the JSON shape before the scenario uses any response data. */
    async json<T>(
      endpoint: string,
      schema: GenericSchema<unknown, T>,
      options: ReaderOptions = {},
    ) {
      const response = await readerRequest(
        endpoint,
        options,
        "application/json",
      );
      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        throw new Error(`${endpoint}: invalid JSON response`);
      }
      const result = safeParse(schema, payload);
      if (!result.success) {
        const path =
          result.issues[0].path?.map(({ key }) => key).join(".") ?? "body";
        throw new Error(`${endpoint}: unexpected response shape at ${path}`);
      }
      return result.output;
    },
    async text(endpoint: string, options: ReaderOptions = {}): Promise<string> {
      const response = await readerRequest(endpoint, options, "text/plain");
      return response.text();
    },
  };
}
