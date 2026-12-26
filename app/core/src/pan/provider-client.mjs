import { AdapterUnavailable, AuthExpired, CapabilityUnsupported, HubError, NetworkError, NotFound, RateLimited, ShareInvalid, UpstreamError } from "../util/errors.mjs";

const MAP = {
  AUTH_EXPIRED: AuthExpired, SHARE_INVALID: ShareInvalid, RATE_LIMITED: RateLimited,
  NOT_FOUND: NotFound, CAPABILITY_UNSUPPORTED: CapabilityUnsupported,
  UPSTREAM_ERROR: UpstreamError,
  NETWORK_ERROR: NetworkError,
};

export class ProviderClient {
  constructor({ provider, url, token }) {
    this.provider = provider;
    this.url = url.replace(/\/$/, "");
    this.token = token;
  }
  async call(method, path, body = null, timeoutMs = 120000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`${this.url}${path}`, {
        method, signal: controller.signal,
        headers: { "content-type": "application/json", "x-adapter-token": this.token },
        body: body == null ? undefined : JSON.stringify(body),
      });
      const data = await response.json();
      if (!data.ok) {
        const message = data.message || data.code || "adapter error";
        const ErrorClass = MAP[data.code];
        // Mapped errors take a message; the HubError fallback takes (code, message).
        if (ErrorClass) throw new ErrorClass(message);
        const error = new HubError(data.code || "UPSTREAM_ERROR", message);
        // Adapters may attach structured guidance to a failure (e.g. the
        // verify link for Baidu's interactive security check).
        if (data.detail) error.detail = data.detail;
        throw error;
      }
      return data;
    } catch (error) {
      if (error.name === "AbortError") throw new AdapterUnavailable(`${this.provider} adapter timeout`);
      if (error.code) throw error;
      throw new AdapterUnavailable(`${this.provider}: ${error.message || error}`);
    } finally { clearTimeout(timer); }
  }
  async manifest() { return this.call("GET", "/v1/manifest", null, 5000); }
}
