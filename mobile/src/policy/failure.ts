export type Failure = { title: string; detail: string };

const OFFLINE: Failure = {
  title: "You are offline",
  detail: "Zorro opens again when the phone has a connection.",
};
const NOT_FOUND: Failure = {
  title: "Server not found",
  detail: "Check the connection, the VPN if your server needs one, and the address.",
};
const TIMEOUT: Failure = {
  title: "The server did not answer",
  detail: "It may be off, or only reachable through a VPN.",
};
const INSECURE: Failure = {
  title: "The connection is not secure",
  detail: "The server's certificate is not valid for this address, so nothing was opened.",
};
const UNREACHABLE: Failure = {
  title: "Zorro could not be reached",
  detail: "Check the connection and that the server is running.",
};

export const CRASHED: Failure = {
  title: "The page stopped",
  detail: "The phone closed the page. Nothing on the server was changed.",
};

// Android uses small negative codes and iOS uses -999 and below, so one table serves both.
const BY_CODE = new Map<number, Failure>([
  [-2, NOT_FOUND],
  [-8, TIMEOUT],
  [-11, INSECURE],
  [-1001, TIMEOUT],
  [-1003, NOT_FOUND],
  [-1006, NOT_FOUND],
  [-1009, OFFLINE],
  [-1020, OFFLINE],
]);

/** Undefined when the load was only replaced or turned into a download, which is not a failure. */
export function loadFailure(error: {
  code: number;
  domain?: string;
  description?: string;
}): Failure | undefined {
  const { code, domain, description = "" } = error;
  if (code === -999 || (code === 102 && domain === "WebKitErrorDomain")) return undefined;
  if ((code <= -1200 && code >= -1206) || /\b(ssl|certificate)\b/i.test(description)) return INSECURE;
  return BY_CODE.get(code) ?? UNREACHABLE;
}

/**
 * Undefined when the page should stay visible. That includes 401, because the gateway sends its sign-in page
 * with that status.
 */
export function httpFailure(status: number): Failure | undefined {
  if (status === 403)
    return {
      title: "The server refused this address",
      detail: "The address must be exactly the ZORRO_ORIGIN that the server uses.",
    };
  if (status >= 500)
    return { title: "Zorro is not available", detail: `The server answered with error ${status}.` };
  return undefined;
}
