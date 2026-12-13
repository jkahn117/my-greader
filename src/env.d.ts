// The optional Analytics Engine credential is managed separately from required
// secrets. DEV_MODE is injected only for local development and tests.
declare namespace Cloudflare {
  interface Env {
    CF_API_TOKEN?: string;
    DEV_MODE?: string;
    SUMMARY_DEMO_PAGE?: string;
  }
}
