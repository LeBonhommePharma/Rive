const DEFAULT_MAX_JSON_BYTES = 32 * 1024 * 1024;
const MAX_ERROR_BYTES = 8 * 1024;
const MAX_ERROR_TEXT_LENGTH = 200;

/**
 * How long a request may stay silent. The clock restarts with the headers and
 * with every chunk, so a slow phone downloading a large atlas is never cut off,
 * while a connection that has died ends instead of leaving a spinner up for ever.
 */
export const IDLE_TIMEOUT_MS = 20_000;

type ReadOptions = {
  idleMs?: number;
  /** Runs once the request is given up on, so its owner can abort it. */
  onIdle?: () => void;
};

/** Settles as `step` does, or rejects when nothing has come of it for `idleMs`. */
function progress<V>(step: V | Promise<V>, { idleMs = IDLE_TIMEOUT_MS, onIdle }: ReadOptions): Promise<V> {
  return new Promise<V>((resolve, reject) => {
    const timer = setTimeout(() => {
      // Reject first: aborting makes `step` fail too, with the browser's own words.
      reject(new Error("Le serveur ne répond plus. Réessaie dans un instant."));
      onIdle?.();
    }, idleMs);
    Promise.resolve(step).then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

async function readBytes(response: Response, maxBytes: number, options: ReadOptions): Promise<Uint8Array> {
  if (!response.body) throw new Error("Réponse vide.");
  const reader = response.body.getReader();
  try {
    const advertised = response.headers.get("content-length");
    if (advertised && Number(advertised) > maxBytes) throw new Error("Réponse trop volumineuse.");
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await progress(reader.read(), options);
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw new Error("Réponse trop volumineuse.");
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  } catch (error) {
    // Not awaited: a dead connection may never acknowledge it.
    reader.cancel().catch(() => {});
    throw error;
  }
}

/** What the server said went wrong. The API answers `{ error }` in French; a proxy's error page does not count. */
async function refusal(response: Response, options: ReadOptions): Promise<string> {
  try {
    const body: unknown = JSON.parse(new TextDecoder().decode(await readBytes(response, MAX_ERROR_BYTES, options)));
    const said = body && typeof body === "object" ? (body as { error?: unknown }).error : null;
    if (typeof said === "string" && said.trim()) return said.trim().slice(0, MAX_ERROR_TEXT_LENGTH);
  } catch {
    /* no usable body: name the status instead */
  }
  return `Le serveur a répondu par une erreur (HTTP ${response.status}).`;
}

/**
 * Read a JSON answer. Every failure but an abort carries a French sentence fit
 * to show the rider. Pass the promise `fetch` returned, not the awaited
 * response, so that the wait for the headers is covered as well.
 */
export async function readJsonResponse<T>(
  source: Response | Promise<Response>,
  maxBytes = DEFAULT_MAX_JSON_BYTES,
  options: ReadOptions = {},
): Promise<T> {
  let bytes: Uint8Array;
  try {
    const response = await progress(source, options);
    if (!response.ok) throw new Error(await refusal(response, options));
    bytes = await readBytes(response, maxBytes, options);
  } catch (error) {
    // `fetch` and the body reader report every network failure as a TypeError, in the browser's language.
    if (error instanceof TypeError) throw new Error("Connexion impossible. Vérifie ton accès à Internet.", { cause: error });
    throw error;
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  } catch (error) {
    throw new Error("Réponse illisible.", { cause: error });
  }
}

export async function fetchJson<T>(url: string, maxBytes = DEFAULT_MAX_JSON_BYTES): Promise<T> {
  const request = new AbortController();
  return readJsonResponse<T>(fetch(url, { redirect: "error", signal: request.signal }), maxBytes, {
    onIdle: () => request.abort(),
  });
}
