export class HubError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = this.constructor.name;
    this.code = code;
    this.status = status;
  }
}
export class ConfigError extends HubError {
  constructor(message) { super("CONFIG_ERROR", message, 500); }
}
export class AuthExpired extends HubError {
  constructor(message = "百度账号认证失效") { super("AUTH_EXPIRED", message, 401); }
}
export class ShareInvalid extends HubError {
  constructor(message = "分享链接失效") { super("SHARE_INVALID", message, 422); }
}
export class RateLimited extends HubError {
  constructor(message = "触发百度限流") { super("RATE_LIMITED", message, 429); }
}
// 传输层失败（DNS / 连不上 / 超时）。它与「分享失效」这类内容错误有本质区别：
// 前者等几分钟重试就好，后者才该停下来等人处理。分开是为了让调度器能区别对待。
export class NetworkError extends HubError {
  constructor(message = "无法连接网盘服务（DNS 或网络不通）") { super("NETWORK_ERROR", message, 503); }
}
export class UpstreamError extends HubError {
  constructor(message) { super("UPSTREAM_ERROR", message, 502); }
}
export class AdapterUnavailable extends HubError {
  constructor(message) { super("ADAPTER_UNAVAILABLE", message, 503); }
}
export class NotFound extends HubError {
  constructor(message = "not found") { super("NOT_FOUND", message, 404); }
}
export class CapabilityUnsupported extends HubError {
  constructor(message = "provider capability unsupported") { super("CAPABILITY_UNSUPPORTED", message, 422); }
}
